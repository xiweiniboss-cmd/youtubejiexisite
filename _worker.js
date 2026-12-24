// YouTube 解析下载站（Cloudflare Pages 单文件 Worker）
// 根目录放 _worker.js：/api/* 走这里，其余走 env.ASSETS 静态资源
// 解析通道：RedFoxHub /story/api/parseWork/videoDownload/youtube
// 需要环境变量 REDFOX_API_KEY（与小红书/抖音站同一个 key，直接复用）
// 反馈系统：KV 绑定 FEEDBACK_KV、R2 绑定 FEEDBACK_BUCKET、环境变量 FEEDBACK_ADMIN_KEY
//   （与小红书站/TikTok站/抖音站共用同一套 KV/R2/管理密码）
// 人机验证：TURNSTILE_SITE_KEY（公开）+ TURNSTILE_SECRET_KEY（保密），各站共用同一套
//   配了 TURNSTILE_SECRET_KEY 才校验（不配 = 跳过，并在日志里打一次警告）。
//   受保护：/api/parse /api/yt-hd /api/ytdl /api/yt1080-start /api/yt-direct。
//   前端带 X-Turnstile-Token 请求头 时 Worker 调 siteverify，通过后下发 5 分钟的签名通行证 Cookie yt_hp
//   （HMAC-SHA256，密钥由 TURNSTILE_SECRET_KEY 派生，不需要新变量），之后的解析 / 高清 / 下载 / 合并凭 Cookie 放行。
//   /api/yt1080-status、/api/yt1080-file 只认已有任务 id（任务只能经受保护的 yt1080-start 创建），不拦，
//   这样「合并历史（保留 1 小时）」里的成品在通行证过期后也能下载；任务 id 必须是 6–64 位 [A-Za-z0-9_-]，否则 400 不转发。
//   通行证有效时不调 siteverify；只有距 2 小时封顶不足 15 分钟且请求带了新 token 时才真验一次并换全新通行证。
//   siteverify 连不上 / 超时 / 非 2xx → 503 HUMAN_UNAVAILABLE；token 无效 → 403 HUMAN_FAILED；没 token 没通行证 → 403 HUMAN_REQUIRED。
//   /api/ping /api/server-status /api/queue /api/stats 等不拦。
// 高清直连 /api/yt-hd（都不写进仓库，只在 Pages → Settings → Environment variables 配加密变量）：
//   YT_COOKIES   已登录 youtube.com 的 Cookie（请求头 "a=b; c=d"，或 Netscape cookies.txt，或 [{name,value}] JSON）。别名 YT_COOKIE
//   YT_PO_TOKEN  可选。InnerTube player 的 PO Token，放进 serviceIntegrityDimensions.poToken。别名 YT_POT
//                这是 player token，不会写进 googlevideo 的 pot 参数，也绝不能在代码里伪造。
//                数据中心 IP 上，部分视频（例如音乐/现场）会间歇性返回「Sign in to confirm you're not a bot」，
//                或者匿名客户端最多只给到 720P。要稳定拿到 1080P，把真实 player PO Token 配进 YT_PO_TOKEN 后重新部署。
//                生成方式见 yt-dlp PO Token 指南里的 player token（https://github.com/yt-dlp/yt-dlp/wiki/PO-Token-Guide）。
//                /api/diag 的 hasYtPoToken 只在该变量去空白后非空时为 true，不会回显内容。
// 服务器合并 /api/yt1080-*（前端不持有口令，由 Worker 转发）：
//   YT_MERGE_TOKEN  与 EC2 合并服务口令一致；不配则接口直接说明未配置
//   YT_MERGE_BASE   EC2 根地址，默认 http://3-129-45-49.sslip.io:30002
// 服务器状态 /api/server-status（前端「服务器状态」卡片）：Worker 请求 EC2 的
//   GET {YT_MERGE_BASE}/status   请求头 X-Merge-Token: <YT_MERGE_TOKEN>（与 /yt1080-jobs 相同鉴权），超时 5 秒
//   期望返回 200 JSON：
//   {"ok":true,"mem":{"total":字节,"used":字节},"cpu":{"load1":f,"load5":f,"load15":f,"cores":n},
//    "disk":{"total":字节,"used":字节},"uptimeSec":n,"jobs":{"running":n,"queued":n},
//    "running":n,"queued":n,"max_concurrent":n,"max_queue":n}
//   Worker 只取这些字段并转成数字，自己算百分比（CPU = load1/cores*100，封顶 100），口令不会回传。
//   任务数优先读 jobs.*，没有则读顶层 running/queued（新版 /status 就是顶层字段）。
// 队列徽章 /api/queue（前端「当前处理中 X/3 · 排队 Y」）：Worker 请求 EC2 的
//   GET {YT_MERGE_BASE}/queue   不带口令（该接口本身公开），超时 5 秒
//   期望返回 200 JSON：{"running":n,"queued":n,"max_concurrent":n,"max_queue":n}
//   Worker 只回传这四个数字和 ok，绝不附加口令。结果同样边缘缓存约 4 秒并单飞。
//   前端不直连 EC2：默认源站是 http://…:30002，HTTPS 页面会因混合内容被拦。
//   旧版 EC2 没有 /status 返回 404 时视为「在线但未提供详细状态」（statusSupported:false）；
//   401/403 视为在线但口令不匹配（authFailed:true）；500/501/503/505–519/531–599 视为在线但异常（degraded:true）；
//   超时 / 连不上 / 502 / 504 / 520–530 / 带 server: cloudflare 的 5xx / 1016 视为离线（服务器不可达）。
//   响应体最多读 16KB；200 但超出上限算在线但异常（degraded:true）。
//   结果在边缘缓存约 4 秒，同一 isolate 内并发请求共用一次 EC2 请求（单飞）。
//   /api/ping 只给浏览器测「你→本站」延迟。两个接口都不加 CORS 头。
// 年龄限制看 playabilityStatus.reason，不要只看 status：LOGIN_REQUIRED 也会是「Sign in to confirm you're not a bot」。

const REDFOX_BASE = 'https://redfox.hk';
const UA_MOBILE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const UA_PC =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// 附件类型白名单：浏览器传上来的 type 可被伪造，image/svg+xml 这类能带脚本的类型一律拒收
const SAFE_ATTACH_TYPE = /^(image\/(png|jpe?g|pjpeg|gif|webp|heic|heif|avif|bmp)|video\/[a-z0-9.+-]+)$/i;

/* ================= 安全辅助（Round 2）：IP 归一 / CORS 白名单 / 管理员 Cookie 登录 / 跳转逐跳校验 ================= */
// 限流用的 IP 键：IPv4 原样；IPv6 归一到 /64（同一用户通常独占一个 /64，换后 64 位就能拿新配额）
function ipLimitKey(ip) {
  ip = String(ip || '').trim().toLowerCase();
  if (!ip.includes(':')) return ip;
  let s = ip.split('%')[0];
  const v4 = s.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4 && /^::(ffff:)?[\d.]+$/.test(s)) return v4[1]; // IPv4-mapped，按 IPv4 算
  if (v4) s = s.slice(0, -v4[1].length) + '0:0';
  const halves = s.split('::');
  const head = halves[0] ? halves[0].split(':') : [];
  let parts = head;
  if (halves.length > 1) {
    const tail = halves[1] ? halves[1].split(':') : [];
    parts = head.concat(Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), tail);
  }
  parts = parts.slice(0, 4).map((x) => (parseInt(x || '0', 16) || 0).toString(16));
  while (parts.length < 4) parts.push('0');
  return parts.join(':') + '::/64';
}
// ================= 原子频控（D1 rate_counter，和微博站共用同一张表） =================
// 通用：冷却 60 秒（YouTube 解析已设为 0）+ 每 IP（IPv6 按 /64）每天（北京时间）20 次。每日计数按日分键，冷却跨日检查。
// 解析之前用一条条件 UPSERT 原子地「判断 + 占坑」（含既有历史记录，无需迁移）：
//   并发一批请求只有第一个能占到坑；失败的解析也算一次（不能拿坏链接无限刷上游接口）。
// D1 出错 / 超过 2 秒：直接拒绝（503「服务繁忙，请稍后再试」），不再退回 KV。
// 缺少 PARSE_DB 同样拒绝；本地测试需提供 D1，预览不再回退 KV。
const RL_COOLDOWN_SECS = 60;
const RL_DAILY_LIMIT = 20;
// Use the Beijing admission day even if settlement crosses midnight.
// SQLite comparisons require a finite bound. Keep counters and cooldowns intact.
function christmasUnlimited(day) {
  return day >= '2026-12-25' && day <= '2027-01-01';
}
function parseLimit(day) {
  return christmasUnlimited(day) ? Number.MAX_SAFE_INTEGER : RL_DAILY_LIMIT;
}

const PARSE_COOLDOWN_SECS = 0; // YouTube 解析不设间隔（2026-11-19 博士要求）；反馈仍走自己的 600 秒
const RL_TIMEOUT_MS = 2000;
function rlDate(now = Date.now()) {
  return new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
function rlWithTimeout(p, ms) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout')), ms); })]).finally(() => clearTimeout(t));
}
const RL_BUSY = { ok: false, status: 503, msg: '服务繁忙，请稍后再试' };
function rlDeny(now, last, used, limit = RL_DAILY_LIMIT, cooldownSecs = RL_COOLDOWN_SECS) {
  const reset = Math.ceil((86400000 - ((now + 8 * 3600000) % 86400000)) / 1000);
  const cooldown = Math.max(0, Math.ceil((last + cooldownSecs * 1000 - now) / 1000));
  if (used >= limit) return { ok: false, status: 429, retryAfter: Math.max(reset, cooldown), msg: '今日解析次数已用完（' + limit + ' 次），明天再来吧' };
  if (cooldownSecs > 0 && last && now - last < cooldownSecs * 1000) {
    const wait = cooldown;
    return { ok: false, status: 429, retryAfter: wait, msg: '解析太频繁，请 ' + wait + ' 秒后再试' };
  }
  return null;
}
async function rateTake(env, site, rawIp, limit = RL_DAILY_LIMIT, cooldownSecs = RL_COOLDOWN_SECS, increment = 1) {
  const ip = ipLimitKey(rawIp);
  if (!ip) return RL_BUSY;
  const now = Date.now();
  if (site === 'youtube') limit = parseLimit(rlDate(now));
  const prefix = site + ':' + ip + ':';
  const upper = prefix + '~'; // Stored suffixes are ISO dates; use the primary-key range, not a full-table scan.
  const k = prefix + new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const db = env && env.PARSE_DB;
  if (db && typeof db.prepare === 'function') {
    try {
      const got = await rlWithTimeout(db.prepare(
        'INSERT INTO rate_counter (k, n, last, exp) SELECT ?, ?, ?, ? WHERE ' +
        '(? <= 0 OR NOT EXISTS (SELECT 1 FROM rate_counter WHERE k >= ? AND k < ? AND last > ?)) ' +
        'ON CONFLICT(k) DO UPDATE SET n = n + excluded.n, last = excluded.last ' +
        'WHERE rate_counter.last <= ? AND rate_counter.n < ? RETURNING n'
      ).bind(k, increment, now, now + 2 * 86400000, cooldownSecs, prefix, upper, now - cooldownSecs * 1000, now - cooldownSecs * 1000, limit).first(), RL_TIMEOUT_MS);
      if (got) return { ok: true, key: k };
      // Explain rejection using the newest admission across days, but only today's count.
      const cur = await rlWithTimeout(db.prepare(
        'SELECT (SELECT n FROM rate_counter WHERE k = ?) AS n, MAX(last) AS last FROM rate_counter WHERE k >= ? AND k < ?'
      ).bind(k, prefix, upper).first(), RL_TIMEOUT_MS);
      return rlDeny(now, Number(cur && cur.last) || 0, Number(cur && cur.n) || 0, limit, cooldownSecs) || { ok: false, status: 429, retryAfter: 1, msg: '解析太频繁，请稍后再试' };
    } catch (e) { return RL_BUSY; } // D1 挂了 / 超时：拒绝，不退回 KV
  }
  return RL_BUSY; // Missing D1 is a configuration failure, including public previews.
}
async function rateUsed(env, site, rawIp) {
  const ip = ipLimitKey(rawIp);
  if (!ip) return null;
  const db = env && env.PARSE_DB;
  if (db && typeof db.prepare === 'function') {
    try {
      const cur = await rlWithTimeout(db.prepare('SELECT n FROM rate_counter WHERE k = ?').bind(site + ':' + ip + ':' + rlDate()).first(), RL_TIMEOUT_MS);
      return Number(cur && cur.n) || 0;
    } catch {}
  }
  return null; // Unknown quota must not look like a fresh allowance.
}
// 人机验证 fail-closed：没配 TURNSTILE_SECRET_KEY 就拒绝解析，除非明确设了 TURNSTILE_DISABLED=1

// ================= yt-hd / yt-direct 计数 + 小票 =================
// 前端解析成功后会自动打一次 /api/yt-hd，所以它们不跟解析抢同一个坑：
//   解析成功 → 给「这个视频 ID + 这个 IP」发一张 10 分钟的小票：yt-hd 限用 1 次、yt-direct 限用 2 次，带票不扣次数；
//   没票（或票用完 / 过期 / 换了 IP 或视频）→ 扣 yt-hd 和 yt-direct 共用的单独计数：每 IP 每天 20 次，不设冷却。
// 小票存在 D1 rate_counter（n = 已用次数，exp = 过期时间），用一条带条件的 UPDATE 原子核销，并发也只能用够限定次数。
const YT_TICKET_TTL_MS = 10 * 60 * 1000;
const YT_TICKET_USES = { hd: 1, direct: 2 };
const YT_EXTRA_DAILY_LIMIT = 20;
function ytTicketKey(kind, ip, vid) { return 'ytt:' + kind + ':' + ip + ':' + vid; }
async function ytTicketIssue(env, rawIp, vid) {
  const ip = ipLimitKey(rawIp);
  const db = env && env.PARSE_DB;
  if (!ip || !vid || !db || typeof db.prepare !== 'function') return false;
  const exp = Date.now() + YT_TICKET_TTL_MS;
  for (const kind of Object.keys(YT_TICKET_USES)) {
    try {
      await rlWithTimeout(db.prepare(
        'INSERT INTO rate_counter (k, n, last, exp) VALUES (?, 0, 0, ?) ON CONFLICT(k) DO UPDATE SET n = 0, last = 0, exp = excluded.exp'
      ).bind(ytTicketKey(kind, ip, vid), exp).run(), RL_TIMEOUT_MS);
    } catch { return false; }
  }
  return true;
}
async function ytTicketUse(env, kind, rawIp, vid) {
  const ip = ipLimitKey(rawIp);
  const db = env && env.PARSE_DB;
  if (!ip || !vid || !db || typeof db.prepare !== 'function') throw new Error('ticket storage unavailable');
  try {
    const got = await rlWithTimeout(db.prepare(
      'UPDATE rate_counter SET n = n + 1, last = ? WHERE k = ? AND n < ? AND exp > ? RETURNING n'
    ).bind(Date.now(), ytTicketKey(kind, ip, vid), YT_TICKET_USES[kind], Date.now()).first(), RL_TIMEOUT_MS);
    return !!got;
  } catch { throw new Error('ticket storage unavailable'); }
}
// 带票放行；没票扣 yt-hd / yt-direct 的单独计数（D1 挂了照样拒绝）
async function ytExtraTake(request, env, kind, vid) {
  const ip = request.headers.get('cf-connecting-ip') || '';
  try { if (await ytTicketUse(env, kind, ip, vid)) return { ok: true }; }
  catch { return RL_BUSY; }
  const rl = await rateTake(env, 'youtube_hd', ip, YT_EXTRA_DAILY_LIMIT, 0);
  if (!rl.ok && rl.status === 429) return { ...rl, msg: '今日高清获取次数已用完（' + YT_EXTRA_DAILY_LIMIT + ' 次），明天再来吧' };
  return rl;
}
// ================= 小票 end =================

function turnstileDisabled(env) {
  return /^(1|true|yes|on)$/i.test(String((env && env.TURNSTILE_DISABLED) || '').trim());
}
// ================= 原子频控 end =================

function clientIpKey(request) {
  return ipLimitKey(request.headers.get('cf-connecting-ip') || '');
}

// CORS：只给本站来源回显 Origin（同源、站点 pages.dev 域名及其预览子域、环境变量 ALLOWED_ORIGINS 里的自定义域名）
const SITE_ORIGINS = ["https://youtubejiexisite.pages.dev"];
function originAllowed(origin, request, env) {
  if (!origin) return false;
  let o;
  try { o = new URL(origin); } catch { return false; }
  if (origin === new URL(request.url).origin) return true;
  const extra = String((env && env.ALLOWED_ORIGINS) || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
  if (SITE_ORIGINS.includes(origin) || extra.includes(origin)) return true;
  return o.protocol === 'https:' && SITE_ORIGINS.some((s) => o.hostname.endsWith('.' + new URL(s).hostname));
}
function applyCors(request, env, resp) {
  if (!resp || !new URL(request.url).pathname.startsWith('/api/')) return resp;
  const origin = request.headers.get('Origin') || '';
  const r = new Response(resp.body, resp);
  r.headers.delete('Access-Control-Allow-Origin');
  if (originAllowed(origin, request, env)) r.headers.set('Access-Control-Allow-Origin', origin);
  r.headers.append('Vary', 'Origin');
  return r;
}

// 代理抓取：手动跟随跳转（最多 maxHops 次），每一跳都只允许 https + 白名单域名，否则返回 null
async function fetchAllowedHops(url, init, isAllowed, maxHops = 5) {
  let cur = String(url);
  for (let hop = 0; hop <= maxHops; hop++) {
    let u;
    try { u = new URL(cur); } catch { return null; }
    if (u.protocol !== 'https:' || !isAllowed(u.hostname)) return null;
    const resp = await fetch(u.toString(), { ...init, redirect: 'manual' });
    const loc = resp.headers.get('location');
    if (resp.status >= 300 && resp.status < 400 && loc) {
      try { if (resp.body) await resp.body.cancel(); } catch {}
      try { cur = new URL(loc, u).toString(); } catch { return null; }
      continue;
    }
    return resp;
  }
  return null;
}

// 管理员登录：POST /api/admin/login 校验 Turnstile + FEEDBACK_ADMIN_KEY 后下发 HttpOnly Cookie（HMAC 签名，12 小时有效）；
// 已全面加固：D1 原子先占位防并发爆破（单站单 IP 10 次/15分 + 跨站全局 af_fail:global 60 次/15分，fail-closed 503）、
// 随机 key HMAC-SHA256 双摘要定长恒时比对、严格同源（拒绝无 Origin 裸 POST）、流式 4KB 请求体上限、
// 登出立即服务端吊销 Cookie（jx_rev:*）、彻底下线 URL ?key= 明文密码登录。
const ADMIN_COOKIE = 'jx_admin';
const ADMIN_SESSION_SECS = 12 * 3600;
const ADMIN_FAIL_MAX = 10; // 同一 IP（IPv6 /64）15 分钟内最多输错 10 次
const ADMIN_FAIL_GLOBAL_MAX = 60; // 与 allfeedback 共享的跨站全局 15 分钟上限
const ADMIN_FAIL_WINDOW_SECS = 900;
const ADMIN_BODY_MAX = 4096;
const ADMIN_KEY_MAX = 256;
const ADMIN_TS_ACTION = 'admin_login';
const ADMIN_IPV4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
function adminNormIp(raw) {
  const v = String(raw == null ? '' : raw).trim().toLowerCase();
  if (ADMIN_IPV4_RE.test(v)) return v;
  if (/^[0-9a-f:.]{2,45}(::\/64)?$/.test(v) && v.includes(':')) {
    const k = ipLimitKey(v.replace(/::\/64$/, '::'));
    return /^[0-9a-f]{1,4}(:[0-9a-f]{1,4}){3}::\/64$/.test(k) ? k : '';
  }
  return '';
}
function adminFlagOn(v) { return /^(1|true|yes|on)$/i.test(String(v == null ? '' : v).trim()); }
function safeEqual(a, b) {
  a = String(a); b = String(b);
  const len = Math.max(a.length, b.length);
  let x = a.length ^ b.length;
  for (let i = 0; i < len; i++) x |= (i < a.length ? a.charCodeAt(i) : 0) ^ (i < b.length ? b.charCodeAt(i) : 0);
  return x === 0;
}
async function adminTimingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const nonce = new Uint8Array(32);
  crypto.getRandomValues(nonce);
  const k = await crypto.subtle.importKey('raw', nonce, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const [da, db] = await Promise.all([
    crypto.subtle.sign('HMAC', k, enc.encode(String(a))),
    crypto.subtle.sign('HMAC', k, enc.encode(String(b))),
  ]);
  const ua = new Uint8Array(da), ub = new Uint8Array(db);
  let x = 0;
  for (let i = 0; i < ua.length; i++) x |= ua[i] ^ ub[i];
  return x === 0;
}
async function adminSha256(msg) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(msg)));
  let out = '';
  for (const b of new Uint8Array(d)) out += b.toString(16).padStart(2, '0');
  return out;
}
async function adminSig(secret, exp) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode('jx-admin|' + exp)));
  let s = '';
  for (const b of sig) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function adminCookieValue(request) {
  const raw = request.headers.get('Cookie') || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === ADMIN_COOKIE) return part.slice(i + 1).trim();
  }
  return '';
}
async function adminIsRevoked(db, raw) {
  if (!db || typeof db.prepare !== 'function' || !raw) return false;
  try {
    const rev = await db.prepare('SELECT exp FROM rate_counter WHERE k = ?').bind('jx_rev:' + (await adminSha256(raw))).first();
    return !!(rev && Number(rev.exp) > Date.now());
  } catch (e) {
    if (/no such table/i.test(String((e && e.message) || e))) return false;
    return true;
  }
}
async function isAdmin(request, env) {
  const secret = String((env && env.FEEDBACK_ADMIN_KEY) || '');
  if (!secret) return false;
  const raw = adminCookieValue(request);
  const m = raw.match(/^(\d{9,11})\.([A-Za-z0-9_-]{20,})$/);
  if (!m || Number(m[1]) < Math.floor(Date.now() / 1000)) return false;
  if (!(await adminTimingSafeEqual(m[2], await adminSig(secret, m[1])))) return false;
  if (await adminIsRevoked(env && env.PARSE_DB, raw)) return false;
  return true;
}
async function adminSetCookie(env) {
  const secret = String(env.FEEDBACK_ADMIN_KEY);
  const db = env && env.PARSE_DB;
  let exp = Math.floor(Date.now() / 1000) + ADMIN_SESSION_SECS;
  if (db && typeof db.prepare === 'function') {
    for (let i = 0; i < 5; i++) {
      const val = exp + '.' + (await adminSig(secret, exp));
      if (!(await adminIsRevoked(db, val))) break;
      exp++;
    }
  }
  return ADMIN_COOKIE + '=' + exp + '.' + (await adminSig(secret, exp)) +
    '; Path=/; Max-Age=' + ADMIN_SESSION_SECS + '; HttpOnly; Secure; SameSite=Strict';
}
function adminClearCookie() {
  return ADMIN_COOKIE + '=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict';
}
async function adminReadJson(request, maxBytes) {
  const declared = Number(request.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, status: 413, error: '请求内容过大' };
  let raw = '';
  try {
    if (request.body && typeof request.body.getReader === 'function') {
      const reader = request.body.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) { try { await reader.cancel(); } catch {} return { ok: false, status: 413, error: '请求内容过大' }; }
        chunks.push(value);
      }
      const buf = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
      raw = new TextDecoder().decode(buf);
    } else {
      raw = await request.text();
      if (new TextEncoder().encode(raw).byteLength > maxBytes) return { ok: false, status: 413, error: '请求内容过大' };
    }
  } catch { return { ok: false, status: 400, error: '请求格式错误' }; }
  let data;
  try { data = JSON.parse(raw); } catch { return { ok: false, status: 400, error: '请求格式错误' }; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, status: 400, error: '请求格式错误' };
  return { ok: true, data };
}
async function adminVerifyTurnstile(token, env, request) {
  if (env && adminFlagOn(env.TURNSTILE_DISABLED)) return { ok: true };
  const site = String((env && env.TURNSTILE_SITE_KEY) || '').trim();
  const secret = String((env && env.TURNSTILE_SECRET_KEY) || '').trim();
  if (!site || !secret) return { ok: false, status: 503, code: 'HUMAN_UNAVAILABLE', error: '人机验证未就绪，请稍后再试' };
  if (typeof token !== 'string' || !token.trim() || token.trim().length > 2048) {
    return { ok: false, status: 400, code: 'HUMAN_REQUIRED', error: '请先完成人机验证后再登录' };
  }
  try {
    const fd = new URLSearchParams({ secret, response: token.trim() });
    const ip = request.headers.get('cf-connecting-ip') || '';
    if (ip) fd.set('remoteip', ip);
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: fd,
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) return { ok: false, status: 503, code: 'HUMAN_UNAVAILABLE', error: '人机验证服务繁忙，请稍后重试' };
    const j = await r.json().catch(() => null);
    if (!j || j.success !== true) return { ok: false, status: 403, code: 'HUMAN_FAILED', error: '人机验证未通过，请重新验证' };
    const reqHost = new URL(request.url).hostname.toLowerCase();
    if (!j.hostname || String(j.hostname).toLowerCase() !== reqHost) return { ok: false, status: 403, code: 'HUMAN_FAILED', error: '人机验证域名不匹配，请刷新重试' };
    if (String(j.action || '') !== ADMIN_TS_ACTION) return { ok: false, status: 403, code: 'HUMAN_FAILED', error: '人机验证场景不匹配，请重新验证' };
    return { ok: true };
  } catch { return { ok: false, status: 503, code: 'HUMAN_UNAVAILABLE', error: '人机验证服务繁忙，请稍后重试' }; }
}
async function adminReserveSlot(db, key, limit, nowMs, winMs) {
  const got = await db.prepare(
    'INSERT INTO rate_counter (k, n, last, exp) VALUES (?, 1, ?, ?) ' +
    'ON CONFLICT(k) DO UPDATE SET ' +
    '  n = CASE WHEN rate_counter.exp <= ? THEN 1 ELSE rate_counter.n + 1 END, ' +
    '  last = excluded.last, ' +
    '  exp = CASE WHEN rate_counter.exp <= ? THEN excluded.exp ELSE rate_counter.exp END ' +
    'WHERE rate_counter.exp <= ? OR rate_counter.n < ? ' +
    'RETURNING n, exp'
  ).bind(key, nowMs, nowMs + winMs, nowMs, nowMs, nowMs, limit).first();
  if (got) return { ok: true };
  const cur = await db.prepare('SELECT exp FROM rate_counter WHERE k = ?').bind(key).first();
  return { ok: false, retryAfter: Math.max(1, Math.ceil(((Number(cur && cur.exp) || (nowMs + winMs)) - nowMs) / 1000)) };
}
// 校验登录密码（D1 原子先占位后验密，fail-closed）：返回 { ok } 或 { ok:false, status, error, retryAfter? }
async function adminCheckPassword(request, env, key) {
  const secret = String((env && env.FEEDBACK_ADMIN_KEY) || '');
  if (!secret) return { ok: false, status: 500, error: '未配置管理密码 FEEDBACK_ADMIN_KEY' };
  if (typeof key !== 'string' || !key) return { ok: false, status: 400, error: '请输入管理密码' };
  if (key.length > ADMIN_KEY_MAX) return { ok: false, status: 400, error: '密码长度超出限制' };
  const ipk = adminNormIp(request.headers.get('cf-connecting-ip') || '');
  if (!ipk) return { ok: false, status: 503, error: '无法识别客户端，请稍后重试' };
  const host = new URL(request.url).hostname.toLowerCase();
  const db = env && env.PARSE_DB;
  const kv = env && env.FEEDBACK_KV;
  const ipKey = 'jx_fail:' + host + ':' + ipk;
  const globalKey = 'af_fail:global';
  let usedD1 = false;
  if (db && typeof db.prepare === 'function') {
    const nowMs = Date.now(), winMs = ADMIN_FAIL_WINDOW_SECS * 1000;
    try {
      const s1 = await adminReserveSlot(db, ipKey, ADMIN_FAIL_MAX, nowMs, winMs);
      if (!s1.ok) return { ok: false, status: 429, error: '密码错误次数过多，请 15 分钟后再试', retryAfter: s1.retryAfter };
      const s2 = await adminReserveSlot(db, globalKey, ADMIN_FAIL_GLOBAL_MAX, nowMs, winMs);
      if (!s2.ok) {
        try { await db.prepare('UPDATE rate_counter SET n = MAX(0, n - 1) WHERE k = ?').bind(ipKey).run(); } catch {}
        return { ok: false, status: 429, error: '当前登录尝试过于频繁，请稍后再试', retryAfter: s2.retryAfter };
      }
      usedD1 = true;
    } catch (e) {
      if (!(/no such table/i.test(String((e && e.message) || e)) && kv)) {
        return { ok: false, status: 503, error: '登录保护服务繁忙，请稍后重试' };
      }
    }
  }
  const fk = 'admfail_' + host + '_' + ipk;
  let fails = 0;
  if (!usedD1) {
    if (!kv) return { ok: false, status: 503, error: '登录保护服务暂不可用，请稍后重试' };
    try { fails = Number((await kv.get(fk)) || 0); } catch { return { ok: false, status: 503, error: '登录保护服务繁忙，请稍后重试' }; }
    if (fails >= ADMIN_FAIL_MAX) return { ok: false, status: 429, error: '密码错误次数过多，请 15 分钟后再试', retryAfter: ADMIN_FAIL_WINDOW_SECS };
  }
  if (!(await adminTimingSafeEqual(key, secret))) {
    if (!usedD1) {
      try { await kv.put(fk, String(fails + 1), { expirationTtl: ADMIN_FAIL_WINDOW_SECS }); }
      catch { return { ok: false, status: 503, error: '登录保护服务繁忙，请稍后重试' }; }
    }
    return { ok: false, status: 403, error: '密码错误' };
  }
  if (usedD1) {
    try {
      await db.prepare('DELETE FROM rate_counter WHERE k = ?').bind(ipKey).run();
      await db.prepare('UPDATE rate_counter SET n = MAX(0, n - 1) WHERE k = ?').bind(globalKey).run();
    } catch {}
  }
  return { ok: true };
}
// 严格同源判断：必须具备同源 Origin 或 Sec-Fetch-Site: same-origin，拒绝无来源裸脚本 POST
function adminSameOrigin(request) {
  const sfs = request.headers.get('Sec-Fetch-Site');
  if (sfs && sfs !== 'same-origin') return false;
  const o = request.headers.get('Origin');
  if (o && o !== new URL(request.url).origin) return false;
  if (!o && sfs !== 'same-origin') return false;
  return true;
}
function adminJson(data, status, cookie, extra) {
  const h = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  });
  if (cookie) h.append('Set-Cookie', cookie);
  if (extra) for (const [k, v] of Object.entries(extra)) h.set(k, v);
  return new Response(JSON.stringify(data), { status: status || 200, headers: h });
}
async function handleAdminLogin(request, env) {
  if (request.method !== 'POST') return adminJson({ ok: false, error: '方法不支持' }, 405);
  const ct = request.headers.get('content-type') || '';
  if (!ct.toLowerCase().includes('application/json')) return adminJson({ ok: false, error: '请求格式错误' }, 415);
  if (!adminSameOrigin(request)) return adminJson({ ok: false, error: '禁止跨站登录' }, 403);
  if (!String((env && env.FEEDBACK_ADMIN_KEY) || '')) return adminJson({ ok: false, error: '未配置管理密码 FEEDBACK_ADMIN_KEY' }, 500);
  const parsed = await adminReadJson(request, ADMIN_BODY_MAX);
  if (!parsed.ok) return adminJson({ ok: false, error: parsed.error }, parsed.status);
  const key = parsed.data.key;
  if (typeof key !== 'string' || !key) return adminJson({ ok: false, error: '请输入管理密码' }, 400);
  if (key.length > ADMIN_KEY_MAX) return adminJson({ ok: false, error: '密码长度超出限制' }, 400);
  const rawTs = request.headers.get('X-Turnstile-Token') ||
    (typeof parsed.data.turnstile === 'string' ? parsed.data.turnstile : '') ||
    (typeof parsed.data['cf-turnstile-response'] === 'string' ? parsed.data['cf-turnstile-response'] : '');
  const ts = await adminVerifyTurnstile(rawTs, env, request);
  if (!ts.ok) return adminJson({ ok: false, code: ts.code, error: ts.error }, ts.status);
  const r = await adminCheckPassword(request, env, key);
  if (!r.ok) return adminJson({ ok: false, error: r.error }, r.status, '', r.retryAfter ? { 'Retry-After': String(r.retryAfter) } : undefined);
  return adminJson({ ok: true }, 200, await adminSetCookie(env));
}
async function handleAdminLogout(request, env) {
  if (request.method !== 'POST') return adminJson({ ok: false, error: '方法不支持' }, 405);
  if (!adminSameOrigin(request)) return adminJson({ ok: false, error: '禁止跨站请求' }, 403);
  const db = env && env.PARSE_DB;
  if (db && typeof db.prepare === 'function' && (await isAdmin(request, env))) {
    const raw = adminCookieValue(request);
    const m = raw.match(/^(\d{9,11})\.[A-Za-z0-9_-]{20,}$/);
    if (m) {
      const expMs = Math.max(Date.now() + 60000, Number(m[1]) * 1000);
      try {
        await db.prepare('INSERT INTO rate_counter (k, n, last, exp) VALUES (?, 1, ?, ?) ON CONFLICT(k) DO UPDATE SET last = excluded.last, exp = excluded.exp')
          .bind('jx_rev:' + (await adminSha256(raw)), Date.now(), expMs).run();
      } catch {}
    }
  }
  return adminJson({ ok: true }, 200, adminClearCookie());
}
const ADMIN_PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'X-Permitted-Cross-Domain-Policies': 'none',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
};
const ADMIN_LOGIN_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer">
<title>管理登录</title>
<style>body{margin:0;font-family:-apple-system,"PingFang SC",sans-serif;background:#0f0f13;color:#f1f1f3;display:flex;min-height:100vh;align-items:center;justify-content:center}
form{background:#1a1a21;border-radius:16px;padding:24px 20px;width:min(350px,92vw)}h1{font-size:18px;margin:0 0 14px}
input{width:100%;box-sizing:border-box;padding:12px;border-radius:10px;border:1px solid #2a2a34;background:#0f0f13;color:#f1f1f3;font-size:15px}
#tsWrap{margin-top:12px;display:none;justify-content:center;min-height:65px}
button{margin-top:12px;width:100%;padding:12px;border:none;border-radius:10px;background:#FE2C55;color:#fff;font-size:15px;cursor:pointer}
button:disabled{opacity:.6;cursor:not-allowed}
#err{color:#ff8ba0;font-size:13px;min-height:18px;margin-top:8px}</style></head>
<body><form id="f" novalidate><h1>管理后台登录</h1><input type="password" id="k" maxlength="256" spellcheck="false" autocomplete="current-password" placeholder="管理密码" required>
<div id="tsWrap"><div id="tsBox"></div></div>
<button type="submit" id="btn">登录</button><div id="err"></div></form>
<script>
(function(){
  var q = new URLSearchParams(location.search).get('err');
  var M = { wrong: '密码错误', locked: '密码错误次数过多，请 15 分钟后再试', nokey: '本站未配置管理密码', cross: '请直接打开本站后台再登录' };
  if (q) document.getElementById('err').textContent = M[q] || '登录失败';
})();
var wid = null, tsTok = '', waiters = [], cfgP = null, scP = null;
function flush(ok, v){ var l = waiters; waiters = []; l.forEach(function(p){ ok ? p[0](v) : p[1](v); }); }
function loadCfg(){
  if (!cfgP) cfgP = fetch('/api/turnstile-key', { cache: 'no-store' }).then(function(r){ return r.json(); })
    .then(function(j){ return (j && j.ok && j.siteKey) ? String(j.siteKey).trim() : ''; })
    .catch(function(){ cfgP = null; return ''; });
  return cfgP;
}
function loadSc(){
  if (window.turnstile) return Promise.resolve();
  if (!scP) scP = new Promise(function(res, rej){
    var s = document.createElement('script'); s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'; s.async = true;
    s.onload = res; s.onerror = function(){ scP = null; rej(new Error('人机验证组件加载失败')); };
    document.head.appendChild(s);
  });
  return scP;
}
function ensureTs(){
  return loadCfg().then(function(sk){
    if (!sk) return '';
    document.getElementById('tsWrap').style.display = 'flex';
    return loadSc().then(function(){
      if (wid === null) {
        wid = window.turnstile.render('#tsBox', {
          sitekey: sk, action: 'admin_login', theme: 'dark', language: 'zh-cn',
          callback: function(t){ tsTok = t || ''; flush(true, tsTok); },
          'error-callback': function(){ tsTok = ''; flush(false, new Error('人机验证未通过，请重试')); return true; },
          'expired-callback': function(){ tsTok = ''; try { window.turnstile.reset(wid); } catch(e){} }
        });
      }
      return sk;
    });
  });
}
ensureTs().catch(function(){});
document.getElementById('f').onsubmit = async function(e){
  e.preventDefault();
  var err = document.getElementById('err'), btn = document.getElementById('btn'), kv = document.getElementById('k').value;
  err.textContent = '';
  if (!kv) { err.textContent = '请输入管理密码'; return; }
  btn.disabled = true; btn.textContent = '验证中…';
  var tok = '';
  try {
    var sk = await ensureTs();
    if (sk) {
      tok = tsTok || (wid !== null && window.turnstile ? (window.turnstile.getResponse(wid) || '') : '');
      if (!tok) tok = await new Promise(function(res, rej){
        var tm = setTimeout(function(){ rej(new Error('请先完成人机验证后再点登录')); }, 90000);
        waiters.push([function(v){ clearTimeout(tm); res(v); }, function(er){ clearTimeout(tm); rej(er); }]);
      });
    }
    btn.textContent = '登录中…';
    var hdr = { 'Content-Type': 'application/json' };
    if (tok) hdr['X-Turnstile-Token'] = tok;
    var r = await fetch('/api/admin/login', { method: 'POST', headers: hdr, body: JSON.stringify({ key: kv, turnstile: tok }), credentials: 'same-origin' });
    var j = await r.json().catch(function(){ return null; });
    if (tok && wid !== null && window.turnstile) { tsTok = ''; try { window.turnstile.reset(wid); } catch(x){} }
    if (j && j.ok) location.replace(location.pathname);
    else { err.textContent = (j && j.error) || '登录失败'; document.getElementById('k').select(); }
  } catch (x) {
    err.textContent = (x && x.message) || '网络错误';
  }
  btn.disabled = false; btn.textContent = '登录';
};
<\/script></body></html>`;
// /dashboard：已登录给页面；未登录给登录页。不再接受地址栏 ?key= 明文密码，遇到直接剥离跳转
async function serveAdminPage(request, env, html) {
  const url = new URL(request.url);
  if (url.searchParams.has('key')) {
    return new Response(null, { status: 302, headers: { Location: url.pathname, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
  }
  if (!(await isAdmin(request, env))) return new Response(ADMIN_LOGIN_HTML, { status: 401, headers: ADMIN_PAGE_HEADERS });
  return new Response(html, { headers: ADMIN_PAGE_HEADERS });
}
/* ================= 安全辅助结束 ================= */

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

// Cloudflare Turnstile 人机验证：secret 配了才校验，不配则跳过（向后兼容）
// 返回 'ok' | 'fail'（token 无效 / 过期 / 重复）| 'unavailable'（siteverify 连不上、超时、非 2xx、回的不是 JSON）
async function verifyTurnstileResult(token, secret, request) {
  if (typeof token !== 'string' || !token || token.length > 2048) return 'fail';
  let resp;
  try {
    resp = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret, response: token, remoteip: request.headers.get('cf-connecting-ip') || '' }),
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    return 'unavailable';
  }
  if (!resp.ok) return 'unavailable';
  try {
    const j = await resp.json();
    return j?.success === true && j.hostname === new URL(request.url).hostname ? 'ok' : 'fail';
  } catch {
    return 'unavailable';
  }
}
async function verifyTurnstile(token, secret, request) {
  try {
    return (await verifyTurnstileResult(token, secret, request)) === 'ok';
  } catch {
    return false;
  }
}

// ---------- 人机验证通行证（一次 siteverify 通过后，5 分钟内的解析 / 高清 / 下载 / 合并都不用再点验证） ----------
const YT_HOSTS = ['youtube.com', 'youtu.be', 'youtube-nocookie.com'];
function isYouTubeUrl(u) {
  try {
    const x = new URL(u);
    const h = x.hostname.toLowerCase().replace(/\.$/, '');
    return (x.protocol === 'https:' || x.protocol === 'http:') && YT_HOSTS.some((d) => h === d || h.endsWith('.' + d));
  } catch {
    return false;
  }
}
export const HUMAN_PASS_COOKIE = 'yt_hp';
export const HUMAN_PASS_TTL_SECS = 5 * 60;
export const HUMAN_PASS_MAX_AGE_SECS = 2 * 60 * 60; // 续期封顶：距第一次真验证最多 2 小时
const HUMAN_PASS_RENEW_BELOW_SECS = 3 * 60; // 剩余不足 3 分钟时顺手续期（长下载 / 分段合并不会中途 403）
// 距 2 小时封顶不足 15 分钟时，如果请求里正好带了新的 Turnstile token，就真验一次并换一张全新通行证（重新计 2 小时）
export const HUMAN_PASS_REFRESH_NEAR_CAP_SECS = 15 * 60;
export const HUMAN_PATHS = new Set(['/api/human-pass', '/api/parse', '/api/yt-hd', '/api/ytdl', '/api/yt1080-start', '/api/yt-direct']);
const HUMAN_MSG_REQUIRED = '请先完成人机验证';
const HUMAN_MSG_FAILED = '人机验证未通过，请重试';
const HUMAN_MSG_UNAVAILABLE = '验证服务暂时连不上，请稍后再试';
let _humanUnsetWarned = false;
const _humanNoSiteKeyLogged = new Set(); // 配了 secret 却没配 site key：每个接口路径只报一次错

function b64url(bytes) {
  let s = '';
  const a = new Uint8Array(bytes);
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(str) {
  if (!/^[A-Za-z0-9_-]*$/.test(str)) return null;
  try {
    const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}
// 签名密钥由 TURNSTILE_SECRET_KEY 派生（HMAC(secret, 固定标签)），换 secret 后旧通行证自动作废
async function humanPassKey(secret) {
  const enc = new TextEncoder();
  const root = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const derived = await crypto.subtle.sign('HMAC', root, enc.encode('youtubejiexi-human-pass-v1'));
  return crypto.subtle.importKey('raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
// 通行证格式：v1.<过期秒>.<首次验证秒>.<随机数>.<签名>
export async function signHumanPass(secret, nowSec, firstSec) {
  const now = Math.floor(nowSec ?? Date.now() / 1000);
  const first = Math.floor(firstSec ?? now);
  const exp = Math.min(now + HUMAN_PASS_TTL_SECS, first + HUMAN_PASS_MAX_AGE_SECS);
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(9)));
  const body = 'v1.' + exp + '.' + first + '.' + nonce;
  const sig = await crypto.subtle.sign('HMAC', await humanPassKey(secret), new TextEncoder().encode(body));
  return { value: body + '.' + b64url(sig), exp };
}
// 返回 { exp, first } 或 null（伪造 / 过期 / 格式不对）
export async function verifyHumanPass(value, secret, nowSec) {
  if (typeof value !== 'string' || value.length > 200) return null;
  const parts = value.split('.');
  if (parts.length !== 5 || parts[0] !== 'v1') return null;
  const exp = Number(parts[1]), first = Number(parts[2]);
  if (!Number.isSafeInteger(exp) || !Number.isSafeInteger(first)) return null;
  const sig = b64urlDecode(parts[4]);
  if (!sig || sig.length !== 32) return null;
  const ok = await crypto.subtle.verify(
    'HMAC',
    await humanPassKey(secret),
    sig,
    new TextEncoder().encode(parts.slice(0, 4).join('.')),
  );
  if (!ok) return null;
  const now = Math.floor(nowSec ?? Date.now() / 1000);
  if (exp <= now || exp - first > HUMAN_PASS_MAX_AGE_SECS) return null;
  return { exp, first };
}
function readCookie(request, name) {
  const raw = request.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}
function humanPassCookie(value, exp, nowSec) {
  const maxAge = Math.max(0, exp - Math.floor(nowSec ?? Date.now() / 1000));
  return HUMAN_PASS_COOKIE + '=' + value + '; Path=/api/; Max-Age=' + maxAge + '; HttpOnly; Secure; SameSite=Lax';
}
function humanDenied(code, error, status = 403) {
  return json({ ok: false, code, error }, status);
}
// 配了 TURNSTILE_SECRET_KEY 但没配 TURNSTILE_SITE_KEY：前端渲染不出组件，所有受保护接口都会被拦。只打日志，不输出任何 key 的值。
function warnMissingSiteKey(env, pathname) {
  if ((env.TURNSTILE_SITE_KEY || '').trim()) return;
  const p = String(pathname || '');
  if (_humanNoSiteKeyLogged.has(p)) return;
  _humanNoSiteKeyLogged.add(p);
  console.error('[turnstile] 已配置 TURNSTILE_SECRET_KEY 但缺少 TURNSTILE_SITE_KEY：前端无法显示人机验证组件，' + p + ' 会一直返回 HUMAN_REQUIRED');
}
// 受保护接口的统一门禁。返回 { response }（拒绝）或 { setCookie, tokenUsed }（放行，可能附带新/续期的通行证；
// tokenUsed = 这次调用了 siteverify，前端据此重置组件拿新 token）
export async function checkHuman(request, env) {
  const secret = (env.TURNSTILE_SECRET_KEY || '').trim();
  if (!secret) {
    if (!turnstileDisabled(env)) return { response: json({ ok: false, error: '人机验证未配置，暂停解析', code: 'HUMAN_UNAVAILABLE' }, 503) };
    if (!_humanUnsetWarned) {
      _humanUnsetWarned = true;
      console.warn('[turnstile] 未配置 TURNSTILE_SECRET_KEY：解析接口暂不做人机验证（fail-open）');
    }
    return { setCookie: '', tokenUsed: false };
  }
  const reqUrl = new URL(request.url);
  warnMissingSiteKey(env, reqUrl.pathname);
  const now = Math.floor(Date.now() / 1000);
  // 每次解析都验证新 token；下载和续传仍可复用通行证。
  const pass = reqUrl.pathname === '/api/parse' ? null :
    await verifyHumanPass(readCookie(request, HUMAN_PASS_COOKIE), secret, now);
  const token = request.headers.get('X-Turnstile-Token') || '';
  if (!token && reqUrl.searchParams.has('turnstile')) return { response: humanDenied('HUMAN_REQUIRED', '请刷新页面后重新完成人机验证') };
  if (pass) {
    const cap = pass.first + HUMAN_PASS_MAX_AGE_SECS;
    // 快到 2 小时封顶又带了新 token：真验一次，通过就换全新通行证；没通过 / 验证服务连不上时旧通行证仍有效，照常放行
    if (token && cap - now < HUMAN_PASS_REFRESH_NEAR_CAP_SECS) {
      const r = await verifyTurnstileResult(token, secret, request);
      if (r === 'ok') {
        const fresh = await signHumanPass(secret, now, now);
        return { setCookie: humanPassCookie(fresh.value, fresh.exp, now), tokenUsed: true };
      }
      if (pass.exp - now < HUMAN_PASS_RENEW_BELOW_SECS && cap > pass.exp) {
        const renewed = await signHumanPass(secret, now, pass.first);
        return { setCookie: humanPassCookie(renewed.value, renewed.exp, now), tokenUsed: true };
      }
      return { setCookie: '', tokenUsed: true };
    }
    // 常规路径：通行证有效就放行，不调 siteverify（不浪费前端的 token）
    if (pass.exp - now < HUMAN_PASS_RENEW_BELOW_SECS && cap > pass.exp) {
      const renewed = await signHumanPass(secret, now, pass.first);
      return { setCookie: humanPassCookie(renewed.value, renewed.exp, now), tokenUsed: false };
    }
    return { setCookie: '', tokenUsed: false };
  }
  if (!token) return { response: humanDenied('HUMAN_REQUIRED', HUMAN_MSG_REQUIRED) };
  const r = await verifyTurnstileResult(token, secret, request);
  if (r === 'unavailable') return { response: humanDenied('HUMAN_UNAVAILABLE', HUMAN_MSG_UNAVAILABLE, 503) };
  if (r !== 'ok') return { response: humanDenied('HUMAN_FAILED', HUMAN_MSG_FAILED) };
  const fresh = await signHumanPass(secret, now, now);
  return { setCookie: humanPassCookie(fresh.value, fresh.exp, now), tokenUsed: true };
}
function withSetCookie(resp, cookie, tokenUsed) {
  if ((!cookie && !tokenUsed) || !resp) return resp;
  const out = new Response(resp.body, resp);
  if (cookie) out.headers.append('Set-Cookie', cookie);
  // 告诉前端这次用掉了 Turnstile token（一次性），需要 reset 组件
  if (tokenUsed) out.headers.set('X-Human-Token', 'used');
  return out;
}
export function _resetHumanWarn() { _humanUnsetWarned = false; _humanNoSiteKeyLogged.clear(); }

// ---------- RedFoxHub ----------
async function redfoxPost(path, { apiKey, guardedFetch }, body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  try {
    const resp = await guardedFetch(REDFOX_BASE + path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        REDFOX_API_KEY: apiKey,
        'X-API-KEY': apiKey,
        'User-Agent': UA_PC,
        Accept: 'application/json',
      },
      body: JSON.stringify({ ...body, source: 'youtube-dl-pages' }),
      signal: ctrl.signal,
    });
    const text = await resp.text();
    let j = null;
    try {
      j = JSON.parse(text);
    } catch {
      throw new Error('RedFoxHub 返回了非 JSON 数据（HTTP ' + resp.status + '）');
    }
    if (resp.status === 401)
      throw new Error('RedFoxHub API Key 无效，请检查环境变量 REDFOX_API_KEY 是否正确');
    if (resp.status === 429) throw new Error('请求太频繁，请稍后重试');
    const code = j.code;
    const msg = String(j.msg || j.message || '');
    // 成功码以 2 开头（如 200、2000），其余为错误
    if (code !== undefined && code !== null && !String(code).startsWith('2')) {
      if (code === 401 || code === 4001 || code === 3106 || code === 3107)
        throw new Error('RedFoxHub 鉴权失败：' + (msg || '请检查 REDFOX_API_KEY'));
      if (/余额|balance|insufficient|欠费/i.test(msg))
        throw new Error('RedFoxHub 余额不足，请前往 redfox.hk 控制台充值后再试');
      throw new Error('RedFoxHub：' + (msg || 'code=' + code));
    }
    if (!resp.ok) throw new Error('RedFoxHub 请求失败（HTTP ' + resp.status + '）' + (msg ? '：' + msg : ''));
    return j.data !== undefined ? j.data : j;
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 链接处理 ----------
function extractYoutubeUrl(text) {
  if (!text) return null;
  const m = String(text).match(/https?:\/\/[^\s"'<>]+/i);
  return m ? m[0].replace(/[.,;!?\]]+$/, '') : null;
}

// 提取 video id，支持 watch?v=、youtu.be/、shorts/、embed/、music.youtube.com 等
function extractVideoId(url) {
  const s = String(url || '');
  let m = s.match(/[?&]v=([A-Za-z0-9_-]{11})/);
  if (m) return m[1];
  m = s.match(/youtu\.be\/([A-Za-z0-9_-]{11})/);
  if (m) return m[1];
  m = s.match(/youtube\.com\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})/);
  if (m) return m[1];
  return null;
}

// ---------- 结果提取 ----------
// YouTube 返回 resources: [{type, durationSeconds, downloadUrl, coverUrl}]
// 保留 type/duration 信息供前端展示清晰度
function ensureHttps(u) {
  if (typeof u !== 'string') return u;
  if (u.startsWith('//')) return 'https:' + u;
  return u;
}
function extractResources(data) {
  const out = [];
  const seen = new Set();
  const list = data.resources || data.resource || data.medias || [];
  if (Array.isArray(list)) {
    for (const r of list) {
      if (!r || typeof r !== 'object') continue;
      const url = ensureHttps(r.downloadUrl || r.download_url || r.url || '');
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
      seen.add(url);
      out.push({
        url,
        type: String(r.type || 'video'),
        duration: typeof r.durationSeconds === 'number' ? r.durationSeconds : null,
        cover: ensureHttps(r.coverUrl || r.cover_url || ''),
      });
    }
  }
  // 兼容：没有 resources 数组时从顶层字段兜底
  if (!out.length) {
    for (const k of ['videoUrl', 'video_url', 'downloadUrl', 'download_url', 'url']) {
      const url = ensureHttps(data[k] || '');
      if (typeof url === 'string' && /^https?:\/\//i.test(url) && !seen.has(url)) {
        seen.add(url);
        out.push({ url, type: 'video', duration: null, cover: '' });
      }
    }
  }
  return out;
}

async function parseYoutubeViaRedFox(shareText, apiKey, debug) {
  const rawUrl = extractYoutubeUrl(shareText);
  if (!rawUrl) throw new Error('没找到有效的链接，请粘贴 YouTube 分享链接');
  if (!/youtu\.?be/i.test(rawUrl)) throw new Error('这不是 YouTube 链接，请检查后重试');

  const videoId = extractVideoId(rawUrl);
  const canonical = videoId ? 'https://www.youtube.com/watch?v=' + videoId : null;
  const routes = [];
  if (canonical) routes.push({ name: 'canonical', url: canonical });
  if (rawUrl !== canonical) routes.push({ name: 'raw', url: rawUrl });

  const dbg = debug ? { routes: [] } : null;
  let lastErr = null;
  for (const r of routes) {
    try {
      const data = await redfoxPost('/story/api/parseWork/videoDownload/youtube', apiKey, { url: r.url });
      const resources = extractResources(data || {});
      const title = data.desc || data.title || '';
      const cover = ensureHttps(data.cover || data.coverUrl || data.cover_url || '');
      if (dbg)
        dbg.routes.push({
          name: r.name,
          keys: data ? Object.keys(data) : [],
          resources: resources.length,
        });
      if (resources.length) {
        return {
          title: String(title).slice(0, 200),
          cover,
          videoId: videoId || '',
          resources,
          ...(debug ? { debug: dbg } : {}),
        };
      }
      lastErr = new Error('解析到了内容，但没找到可下载的地址（可能视频已删除或有地区限制）');
      if (dbg) dbg.routes[dbg.routes.length - 1].empty = true;
    } catch (e) {
      if (e.protectedStatus) throw e;
      lastErr = e;
      if (dbg) dbg.routes.push({ name: r.name, error: String(e.message || e).slice(0, 120) });
    }
  }
  const err = new Error(lastErr ? lastErr.message : '解析失败，请稍后重试');
  if (debug) err.debug = dbg;
  throw err;
}

// ---------- 解析 ----------
// 只有非关键统计可在响应后完成。额度和计费仍须同步确认。
async function recordParseStats(kv, cf, ip, deviceId) {
  const cc = String(cf.country || 'XX').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2) || 'XX';
  const entry = { t: Date.now(), ip, dev: deviceId || '', cc, region: cf.region || '', city: cf.city || '' };
  async function increment(key) {
    const current = Number((await kv.get(key)) || 0);
    await kv.put(key, String(current + 1));
  }
  async function history() {
    const key = 'parsehist_youtube';
    const raw = await kv.get(key);
    let list;
    try { list = JSON.parse(raw || '[]'); } catch {}
    await kv.put(key, JSON.stringify([entry, ...(Array.isArray(list) ? list.slice(0, 19) : [])]));
  }
  await Promise.allSettled([increment('stats_parse_youtube'), increment('geoparse_youtube_' + cc), history()]);
}

async function handleParse(request, env, ctx) {
  const apiKey = (env.REDFOX_API_KEY || '').trim();
  if (!apiKey) return json({ ok: false, error: '解析服务暂不可用，请稍后重试' }, 503);
  const reqUrl = new URL(request.url);
  const shareText = reqUrl.searchParams.get('url') || '';
  if (!shareText.trim()) return json({ ok: false, error: '请先粘贴 YouTube 分享链接' }, 400);
  // 文案里有链接但不是本站支持的域名：直接拒绝，不调用计费接口（按解析后的 hostname 判断）
  const firstLink = (String(shareText).match(/https?:\/\/[^\s"'<>]+/) || [])[0] || '';
  if (firstLink && !isYouTubeUrl(firstLink)) return json({ ok: false, error: '只支持 YouTube 链接（youtube.com / youtu.be）' }, 400);
  // debug 输出上游数据结构，只给带管理口令的请求
  const debug = reqUrl.searchParams.get('debug') === '1' && (await isAdmin(request, env));

  // 人机验证在路由里统一做（checkHuman），这里不再重复

  // 频控：不设间隔冷却，只保留每 IP 每天 20 次。解析前原子占坑（D1），并发打不穿，成功后结算
  const parseIp = request.headers.get('cf-connecting-ip') || '';
  const deviceId = new URL(request.url).searchParams.get('deviceId') || '';
  const task = await mediaTask(request,env,ctx,'youtube',shareText);
  if (task.error) return task.error;
  const clock=mediaDeadline(32000);
  const rl = await rateTake(env, 'youtube', parseIp, RL_DAILY_LIMIT, PARSE_COOLDOWN_SECS, 0);
  if (!rl.ok) {
    const response = json({ ok: false, error: rl.msg }, rl.status);
    if (rl.retryAfter) response.headers.set('Retry-After', String(rl.retryAfter));
    return response;
  }

  return await withSuccessSlot(env.PARSE_DB, rl.key, parseLimit(rl.key.slice(-10)), async () => {
    plPass(request); // 人机验证（入口 checkHuman）+ 冷却 + 每日次数都过了：这次解析才记进 D1 parse_log
    try {
      const result = await parseYoutubeViaRedFox(shareText, { apiKey, guardedFetch: redfoxClient(request, env, 'youtube', shareText, ctx, clock) }, debug);
      if (!task.renew) try {
        const saved = await budgetDeadline(env.PARSE_DB.prepare('UPDATE rate_counter SET n=n+1 WHERE k=? RETURNING n').bind(rl.key).first());
        if (!saved) throw protection();
      } catch { return protectionResponse(Object.assign(protection(), {message:'本站次数查询暂不可用，请稍后重试'})); }
      // 预览卡片（allfeedback「解析记录」）：上游没给封面时用视频 ID 拼 i.ytimg.com 缩略图
      plMeta(request, {
        cover: result.cover || (/^[A-Za-z0-9_-]{11}$/.test(result.videoId || '') ? 'https://i.ytimg.com/vi/' + result.videoId + '/hqdefault.jpg' : ''),
        title: result.title,
        media: 'video',
      });
      if (!task.renew && env.FEEDBACK_KV) {
        const stats = recordParseStats(env.FEEDBACK_KV, request.cf || {}, parseIp, deviceId);
        if (ctx?.waitUntil) ctx.waitUntil(stats);
        else await stats;
      }
      return task.finish(json({ ok: true, ...result }));
    } catch (e) {
      if (e.protectedStatus) throw e;
      const body = { ok: false, error: debug ? e.message : '解析失败，请检查分享链接或稍后重试' };
      if (debug && e.debug) body.debug = e.debug;
      return json(body, 502);
    }
  });
}

// ---------- YouTube 直链下载代理 ----------
// googlevideo 不发送 CORS 头，手机端 fetch 会被拦；由 Worker 中转后加 CORS 头返回。
// /api/yt-hd 返回的 media URL 带 ip=<当时的 Worker 出口>。另一次 /api/ytdl 可能从别的边缘出口出去，
// googlevideo 直接 403（进度条一闪就关）。带 v+itag（+client）时，在同一次请求里重新向 player 要直链再拉流。
// 同时带上解析时的 url= 时：重新签发失败或媒体 401/403/410，就在这一次请求里改拉那条直链。
// 只带 url= 的老下载仍走原来的透传。
function ytdlFilename(raw) {
  return String(raw || 'youtube_video.mp4').replace(/["\r\n]/g, '').slice(0, 80) || 'youtube_video.mp4';
}

function isAllowedMediaUrl(mediaUrl) {
  let target = null;
  try { target = new URL(mediaUrl); } catch { return false; }
  const allowed = /(^|\.)googlevideo\.com$|(^|\.)youtube\.com$|(^|\.)youtu\.be$|(^|\.)ytimg\.com$/i;
  return /^https:$/.test(target.protocol) && allowed.test(target.hostname);
}

function ytdlFail(status, opts = {}) {
  const code = status || 0;
  const http = code ? '（HTTP ' + code + '）' : '';
  if (opts.both) {
    return json({
      ok: false,
      error: '直链失效' + http + '。重新签发和解析时的直链都失败了，请改用「服务器合并」。',
    }, 502);
  }
  if (!code) {
    return json({
      ok: false,
      error: '直链失效：没有拿到可下载的视频流。YouTube 可能把服务器当成了机器人，请改用「服务器合并」。',
    }, 502);
  }
  if (code === 401 || code === 403 || code === 410) {
    return json({
      ok: false,
      error: '直链失效（HTTP ' + code + '）。YouTube 限制了这条直链，请改用「服务器合并」。',
    }, 502);
  }
  return json({ ok: false, error: '下载失败（HTTP ' + code + '）' }, 502);
}

function ytdlMediaResponse(resp, filename) {
  const h = new Headers();
  h.set('Content-Type', resp.headers.get('content-type') || 'application/octet-stream');
  const len = resp.headers.get('content-length');
  if (len) h.set('Content-Length', len);
  const cr = resp.headers.get('content-range');
  if (cr) h.set('Content-Range', cr);
  h.set('Accept-Ranges', 'bytes');
  for (const k of ['ETag', 'Last-Modified']) { const v=resp.headers.get(k); if(v) h.set(k,v); }
  h.set('Access-Control-Expose-Headers', 'Content-Range, Content-Length, ETag, Last-Modified');
  h.set('Content-Disposition', 'attachment; filename="' + filename + '"');
  h.set('Cache-Control', 'no-store');
  return new Response(resp.body, { status: resp.status === 206 ? 206 : 200, headers: h });
}

function ytdlUpstreamHeaders(request, ua, extra) {
  const upHeaders = { 'User-Agent': ua || UA_PC, Accept: '*/*' };
  // 登录态客户端（WEB / MWEB / TVHTML5）签发的流，媒体请求也要带同一份 Cookie。
  if (extra?.cookie) {
    upHeaders.Cookie = extra.cookie;
    upHeaders.Referer = 'https://www.youtube.com/';
    upHeaders.Origin = 'https://www.youtube.com';
  }
  const range = request.headers.get('Range');
  if (range && /^bytes=\d+-\d*$/.test(range)) upHeaders.Range = range;
  const ifRange = request.headers.get('If-Range');
  if (ifRange && ifRange.length <= 512) upHeaders['If-Range'] = ifRange;
  return upHeaders;
}

// 先打 yt-hd 用过的那个客户端（通常一次就中）。没有直链再带 visitor 重试，然后换同组里的另外两个。
// 匿名客户端绝不附带 Cookie；Cookie 客户端才附带。
function ytdlResolveSteps(clientKey) {
  const named = YT_CLIENT_BY_KEY[String(clientKey || '').trim()] || null;
  const pool = named
    ? (YT_COOKIE_KEYS.has(named.key) ? YT_COOKIE_CLIENTS : YT_CLIENTS)
    : YT_CLIENTS.concat(YT_COOKIE_CLIENTS);
  const clients = [];
  if (named) clients.push(named);
  for (const c of pool) {
    if (!clients.some((x) => x.key === c.key)) clients.push(c);
  }
  const steps = [];
  if (clients[0]) {
    steps.push({ client: clients[0], withVisitor: false });
    steps.push({ client: clients[0], withVisitor: true });
  }
  for (const c of clients.slice(1, 3)) steps.push({ client: c, withVisitor: false });
  return steps;
}

async function ytdlResolveHit(vid, itag, step, auth) {
  const c = step.client;
  const useCookie = YT_COOKIE_KEYS.has(c.key) && !!auth.cookie;
  const cAuth = useCookie ? auth : { poToken: auth.poToken };
  const visitor = step.withVisitor
    ? await ytVisitorData({ cookie: useCookie ? auth.cookie : '', force: true })
    : '';
  const player = await ytPlayer(vid, c, visitor, cAuth);
  const fmt = findFormatByItag(player, itag);
  if (!fmt || !isAllowedMediaUrl(fmt.url)) return null;
  return { url: fmt.url, ua: c.ua, cookie: useCookie ? auth.cookie : '' };
}

function isAllowedMediaHost(host) {
  return isAllowedMediaUrl('https://' + host + '/');
}
// 手动跟随跳转（最多 5 跳），每一跳都重新校验 https + googlevideo/youtube 白名单；跳出白名单按 502 处理
async function ytdlReadMedia(request, mediaUrl, ua, cookie, signal) {
  const resp = await fetchAllowedHops(mediaUrl, {
    headers: ytdlUpstreamHeaders(request, ua, cookie ? { cookie } : undefined),
    signal,
  }, isAllowedMediaHost);
  return resp || new Response(null, { status: 502 });
}

// fallbackUrl：解析当时的 googlevideo 直链。重新签发拿不到或媒体 401/403/410 时，同一次请求里再试这条。
// 有回退地址时只打一次 player，避免机器人墙把 YTFetch 的每个分段都拖住。
async function proxyResolvedYtDl(request, env, vid, itag, clientKey, filename, fallbackUrl) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 120000);
  const fallbackOk = isAllowedMediaUrl(fallbackUrl);
  try {
    const auth = await ytAuthFromEnv(env || {});
    const steps = ytdlResolveSteps(clientKey);
    const plan = fallbackOk ? steps.slice(0, 1) : steps;
    let fetches = 0;
    let lastStatus = 0;
    for (const step of plan) {
      if (fetches >= 3) break;
      let hit = null;
      try { hit = await ytdlResolveHit(vid, itag, step, auth); } catch { hit = null; }
      if (!hit) continue;
      fetches++;
      let resp = null;
      try {
        resp = await ytdlReadMedia(request, hit.url, hit.ua, hit.cookie, ctrl.signal);
      } catch (e) {
        if (!fallbackOk) throw e;
        break;
      }
      if (resp.ok && resp.body) return ytdlMediaResponse(resp, filename);
      lastStatus = resp.status || 0;
      try { if (resp.body) await resp.body.cancel(); } catch { /* 换下一条直链 */ }
      if (!fallbackOk && lastStatus !== 401 && lastStatus !== 403 && lastStatus !== 410) return ytdlFail(lastStatus);
      if (fallbackOk) break;
    }
    if (fallbackOk) {
      let resp = null;
      try {
        resp = await ytdlReadMedia(request, fallbackUrl, YT_UA[clientKey] || UA_PC, '', ctrl.signal);
      } catch (e) {
        if (!lastStatus) return json({ ok: false, error: '下载失败：' + (e.message || '网络错误') }, 502);
        return ytdlFail(lastStatus, { both: true });
      }
      if (resp.ok && resp.body) return ytdlMediaResponse(resp, filename);
      lastStatus = resp.status || lastStatus;
      try { if (resp.body) await resp.body.cancel(); } catch { /* 两条都失败 */ }
      return ytdlFail(lastStatus, { both: true });
    }
    return ytdlFail(lastStatus);
  } catch (e) {
    return json({ ok: false, error: '下载失败：' + (e.message || '网络错误') }, 502);
  } finally {
    clearTimeout(timer);
  }
}

// D1 is the authority for download tasks and active streams (across isolates).
// A video/legacy URL in a two-hour window is one task; Range/audio requests do not
// consume parse quota. At most 20 tasks/day, 512 requests/task, 6 active streams/IP
// (the normal UI downloads video and audio with 3 ranges each).
export const YTDL_CONCURRENCY = 6;
export const YTDL_TASK_LIMIT = 20;
export const YTDL_REQUEST_LIMIT = 512;
const YTDL_LEASE_MS = 10 * 60 * 1000;
export async function ytdlReserve(request, env, identity) {
  const ip = clientIpKey(request), db = env && env.PARSE_DB;
  const denyBusy = () => ({ deny: json({ ok: false, code: 'DOWNLOAD_UNAVAILABLE', error: RL_BUSY.msg }, 503) });
  if (!ip || !db || typeof db.prepare !== 'function') return denyBusy();
  const now = Date.now(), expiry = now + YTDL_LEASE_MS;
  const a = crypto.getRandomValues(new Uint32Array(2));
  const owner = a[0] * 65536 + (a[1] & 65535);
  let slotKey = '';
  const release = async () => {
    if (!slotKey) return;
    try { await rlWithTimeout(db.prepare('DELETE FROM rate_counter WHERE k = ? AND n = ?').bind(slotKey, owner).run(), RL_TIMEOUT_MS); }
    catch { console.warn('[ytdl] lease release failed; bounded lease retained'); }
  };
  try {
    for (let i = 0; i < YTDL_CONCURRENCY; i++) {
      const key = 'yds:' + ip + ':' + i;
      const got = await rlWithTimeout(db.prepare(
        'INSERT INTO rate_counter(k,n,last,exp) VALUES(?,?,?,?) ON CONFLICT(k) DO UPDATE SET n=excluded.n,last=excluded.last,exp=excluded.exp WHERE rate_counter.exp <= ? RETURNING n'
      ).bind(key, owner, now, expiry, now).first(), RL_TIMEOUT_MS);
      if (got) { slotKey = key; break; }
    }
    if (!slotKey) return { deny: json({ok:false,code:'DOWNLOAD_CONCURRENCY',error:'同时下载的分段过多，请稍后重试'},429) };
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity))), b => b.toString(16).padStart(2,'0')).join('');
    const prefix = 'ydt:' + ip + ':' + rlDate() + ':';
    const key = prefix + Math.floor(now / (2 * 3600000)) + ':' + hash;
    const got = await rlWithTimeout(db.prepare(
      'INSERT INTO rate_counter(k,n,last,exp) SELECT ?,1,?,? WHERE EXISTS(SELECT 1 FROM rate_counter WHERE k=?) OR (SELECT COUNT(*) FROM rate_counter WHERE k>=? AND k<?)<? ' +
      'ON CONFLICT(k) DO UPDATE SET n=n+1,last=excluded.last WHERE rate_counter.n<? RETURNING n'
    ).bind(key, now, now+2*86400000, key, prefix, prefix+'\uffff', YTDL_TASK_LIMIT, YTDL_REQUEST_LIMIT).first(), RL_TIMEOUT_MS);
    if (!got) {
      await release();
      return {deny:json({ok:false,code:'DOWNLOAD_RATE_LIMIT',error:'下载任务或分段请求次数已达上限，请稍后再试'},429)};
    }
    return { release, expiry };
  } catch {
    await release();
    return denyBusy();
  }
}
// Keep the lease until the body ends/cancels/errors, not merely until headers.
// The hard stream deadline precedes lease expiry; a stuck stream cannot overlap
// a reclaimed slot. Clients may continue large downloads with a new Range.
export function ytdlLeasedResponse(resp, lease, request) {
  const reader = resp.body.getReader();
  let finished = false, timer, controller;
  const finish = async () => {
    if (finished) return;
    finished = true; clearTimeout(timer);
    request.signal.removeEventListener('abort', abort);
    await lease.release();
  };
  const abort = () => {
    if (finished) return;
    try { controller.error(new Error('下载已中断，请继续下载')); } catch {}
    void reader.cancel('download aborted').catch(() => {}).then(finish);
  };
  const body = new ReadableStream({
    start(c) {
      controller = c;
      timer = setTimeout(abort, Math.max(1, lease.expiry - Date.now() - 1000));
      request.signal.addEventListener('abort', abort, {once:true});
      if (request.signal.aborted) abort();
    },
    async pull(c) {
      try {
        const chunk = await reader.read();
        if (finished) return;
        if (chunk.done) { await finish(); c.close(); }
        else c.enqueue(chunk.value);
      } catch(e) { await finish(); try { c.error(e); } catch {} }
    },
    async cancel(reason) { try { await reader.cancel(reason); } finally { await finish(); } }
  }, {highWaterMark:0});
  return new Response(body, resp);
}
async function handleYtDl(request, env) {
  const u = new URL(request.url), vid = (u.searchParams.get('v')||'').trim(), itag=(u.searchParams.get('itag')||'').trim();
  const media = u.searchParams.get('url')||'';
  if (vid || itag) {
    if (!/^[A-Za-z0-9_-]{11}$/.test(vid) || !/^\d{1,4}$/.test(itag) || +itag<=0) return json({ok:false,error:'无效的视频或画质参数'},400);
  } else {
    try { new URL(media); } catch { return json({ok:false,error:'无效的下载地址'},400); }
    if (!isAllowedMediaUrl(media)) return json({ok:false,error:'不支持的下载地址'},400);
  }
  const lease = await ytdlReserve(request, env, vid ? 'v:'+vid : 'u:'+media);
  if (lease.deny) return lease.deny;
  try {
    const resp = await handleYtDlUnchecked(request, env);
    if (!resp.ok || !resp.body) { await lease.release(); return resp; }
    return ytdlLeasedResponse(resp, lease, request);
  } catch(e) { await lease.release(); throw e; }
}

async function handleYtDlUnchecked(request, env) {
  const u = new URL(request.url);
  const filename = ytdlFilename(u.searchParams.get('filename'));
  const vid = String(u.searchParams.get('v') || '').trim();
  const itagRaw = String(u.searchParams.get('itag') || '').trim();
  if (vid || itagRaw) {
    if (!/^[A-Za-z0-9_-]{11}$/.test(vid) || !/^\d{1,4}$/.test(itagRaw) || +itagRaw <= 0)
      return json({ ok: false, error: '无效的视频或画质参数' }, 400);
    const clientKey = u.searchParams.get('client') || u.searchParams.get('ua') || '';
    const fallbackUrl = u.searchParams.get('url') || '';
    return proxyResolvedYtDl(
      request,
      env,
      vid,
      +itagRaw,
      clientKey,
      filename,
      isAllowedMediaUrl(fallbackUrl) ? fallbackUrl : '',
    );
  }

  const mediaUrl = u.searchParams.get('url') || '';
  try { new URL(mediaUrl); } catch {
    return json({ ok: false, error: '无效的下载地址' }, 400);
  }
  if (!isAllowedMediaUrl(mediaUrl))
    return json({ ok: false, error: '不支持的下载地址' }, 400);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 120000);
  try {
    const resp = await fetchAllowedHops(mediaUrl, {
      headers: ytdlUpstreamHeaders(request, YT_UA[u.searchParams.get('ua') || ''] || UA_PC),
      signal: ctrl.signal,
    }, isAllowedMediaHost);
    if (!resp) return json({ ok: false, error: '不支持的下载地址' }, 400);
    if (!resp.ok || !resp.body) return ytdlFail(resp.status);
    return ytdlMediaResponse(resp, filename);
  } catch (e) {
    return json({ ok: false, error: '下载失败：' + (e.message || '网络错误') }, 502);
  } finally {
    clearTimeout(timer);
  }
}

/* ================= 反馈系统（KV 存储 + 管理后台，与小红书/TikTok/抖音站共用） ================= */
// 反馈字段长度：message 只算用户自己写的；问题类型 kind、当前输入 link 单独存
const FB_MSG_MAX = 2000;
const FB_LEGACY_MAX = 3000; // 兼容旧前端把类型和链接拼进 message
const FB_KIND_MAX = 20;
const FB_LINK_MAX = 800;
const FB_FILE_MAX = 20 * 1024 * 1024;
// page 只收 http/https 地址，其他（javascript: 等）直接丢掉
function fbSafePage(p) {
  p = String(p || '').trim().slice(0, 200);
  try {
    const u = new URL(p);
    return u.protocol === 'https:' || u.protocol === 'http:' ? p : '';
  } catch {
    return '';
  }
}
// Keep one buffered multipart request per isolate. 20MiB of attachments in total
// (still <=3 files), plus 1MiB envelope, bounds copies within Worker memory.
export const FEEDBACK_BODY_MAX = 21 * 1024 * 1024;
export const FEEDBACK_TOTAL_FILE_MAX = 20 * 1024 * 1024;
let feedbackReading=false;
async function feedbackBodyRequest(request,signal,env) {
  const max=/multipart\/form-data/i.test(request.headers.get('Content-Type')||'')?FEEDBACK_BODY_MAX:16*1024;
  const declared=request.headers.get('Content-Length');
  if(declared!==null&&(!/^\d+$/.test(declared)||!Number.isSafeInteger(+declared)||+declared>max))throw new ResourceError(413,'反馈内容过大，附件合计不能超过20MB');
  if(!request.body)throw new ResourceError(400,'请求格式错误');
  const allowance=declared===null?max:+declared,day=rlDate(),exp=Date.now()+2*86400000;
  await resourceSpend(env,`res:feedback:input:${day}:ip:${clientIpKey(request)}`,allowance,64*1024*1024,exp);
  await resourceSpend(env,`res:feedback:input:${day}:all`,allowance,2*1024*1024*1024,exp);
  const reader=request.body.getReader(),chunks=[];let size=0;
  let rejectAbort;
  const aborted=new Promise((_,reject)=>{rejectAbort=()=>{reject(new ResourceError(408,'上传超时，请重试'));void reader.cancel('feedback deadline').catch(()=>{});};});
  signal.addEventListener('abort',rejectAbort,{once:true});
  if(signal.aborted)rejectAbort();
  try{
    for(;;){const r=await Promise.race([reader.read(),aborted]);if(signal.aborted)throw new ResourceError(408,'上传超时，请重试');if(r.done)break;size+=r.value.byteLength;if(size>allowance){void reader.cancel('feedback body cap').catch(()=>{});throw new ResourceError(413,'反馈内容过大，附件合计不能超过20MB');}chunks.push(r.value);}
    return new Request(request.url,{method:'POST',headers:request.headers,body:new Blob(chunks),signal});
  }finally{signal.removeEventListener('abort',rejectAbort);}
}
async function handleFeedbackSubmit(request,env) {
  if(!env.FEEDBACK_KV)return json({ok:false,error:'反馈功能暂未启用'},500);
  let lease,deadline,reading=false;
  // No request body is consumed before the shared attempt gate and leases.
  try{
    if(feedbackReading)throw new ResourceError(429,'正在处理上传，请稍后重试');
    // Set synchronously, before the first await, to bound all copies per isolate.
    feedbackReading=true;reading=true;
    await resourceRate(request,env,'feedback');
    lease=await resourceLease(request,env,'feedback',1,2,45000);
    deadline=resourceDeadline(request,30000);
    const bodyRequest=await feedbackBodyRequest(request,deadline.signal,env);
    const parsed=await handleFeedbackSubmitUnchecked(bodyRequest,env,request);
    return parsed;
  }catch(e){return resourceResponse(e);}finally{deadline?.close();if(lease)await lease.release();if(reading)feedbackReading=false;if(!request.bodyUsed)void request.body?.cancel().catch(()=>{});}
}

async function handleFeedbackSubmitUnchecked(request, env, originalRequest) {
  if (!env.FEEDBACK_KV) return json({ ok: false, error: '反馈功能暂未启用' }, 500);
  const ct = request.headers.get('content-type') || '';
  let message = '',
    contact = '',
    page = '',
    kind = '',
    link = '',
    tsToken = '',
    files = [];
  const pick = (get) => {
    message = String(get('message') || '').trim();
    contact = String(get('contact') || '').trim().slice(0, 120);
    page = String(get('page') || '');
    kind = String(get('kind') || '').replace(/[\r\n]+/g, ' ').trim().slice(0, FB_KIND_MAX);
    link = String(get('link') || '').trim().slice(0, FB_LINK_MAX);
  };
  if (ct.includes('multipart/form-data')) {
    let form;
    try {
      form = await request.formData();
    } catch {
      return json({ ok: false, error: '请求格式错误' }, 400);
    }
    pick((k) => form.get(k));
    tsToken = String(form.get('cf-turnstile-response') || '');
    files = form.getAll('files').filter((f) => f && typeof f !== 'string' && f.size > 0);
  } else {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: '请求格式错误' }, 400);
    }
    if (!body || typeof body !== 'object') return json({ ok: false, error: '请求格式错误' }, 400);
    pick((k) => body[k]);
    tsToken = String(body['cf-turnstile-response'] || body.tsToken || '');
  }
  page = fbSafePage(page);
  if (!message && kind) message = '（未写具体描述）';
  if (!message) return json({ ok: false, error: '请填写反馈内容' }, 400);
  // 2000 字只算用户自己写的内容；旧前端会把问题类型和链接拼进 message，没带 kind/link 时放宽到 3000
  const msgMax = kind || link ? FB_MSG_MAX : FB_LEGACY_MAX;
  if (message.length > msgMax) return json({ ok: false, error: '内容太长，请精简到 2000 字以内' }, 400);
  // 附件先全部校验（数量 / 类型 / 大小），一个不合格就整单拒绝，不会先传一半
  if (files.length > 3) return json({ ok: false, error: '最多上传 3 个附件' }, 400);
  if (files.reduce((n,f)=>n+f.size,0)>FEEDBACK_TOTAL_FILE_MAX) return json({ok:false,error:'附件合计不能超过20MB'},400);
  for (const f of files) {
    if (!SAFE_ATTACH_TYPE.test(f.type || '')) return json({ ok: false, error: '只支持图片和视频附件' }, 400);
    if (f.size > FB_FILE_MAX) return json({ ok: false, error: '单个附件不能超过 20MB' }, 400);
  }

  const tsSecret = String(env.TURNSTILE_SECRET_KEY || '').trim();
  if (!tsSecret && !turnstileDisabled(env)) return json({ok:false,error:'人机验证未配置，暂停反馈'},503);
  if (tsSecret) {
    if (!tsToken) return json({ ok: false, error: '请先完成人机验证' }, 400);
    const tsOk = await verifyTurnstile(tsToken, tsSecret, request);
    if (!tsOk) return json({ ok: false, error: '人机验证未通过，请重试' }, 403);
  }

  if(request.signal.aborted)throw new ResourceError(408,'上传超时，请重试');
  const clientIp = request.headers.get('cf-connecting-ip') || '';
  // Atomic shared cooldown immediately before storage, not KV get-then-put.
  // Failed storage retains the reservation: ambiguous writes cannot be retried
  // indefinitely to amplify R2 operations. Attempts have a separate entry budget.
  const admission = await rateTake(env,'youtube_feedback',clientIp,20,600);
  if(!admission.ok)return json({ok:false,error:admission.msg},admission.status);
  const uploadBytes=files.reduce((n,f)=>n+f.size,0),day=rlDate(),exp=Date.now()+2*86400000;
  await resourceSpend(env,`res:feedback:bytes:${day}:ip:${clientIpKey(request)}`,uploadBytes,60*1024*1024,exp);
  await resourceSpend(env,`res:feedback:bytes:${day}:all`,uploadBytes,512*1024*1024,exp);

  const id = 'fb_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  const attachments = [];
  const uploaded = [];
  // 任何一步存储失败：把这次已经传上去的附件删掉，返回 JSON 错误（不再抛异常变成 Cloudflare 错误页）
  const cleanup = async () => {
    for (const k of uploaded) {
      try { await env.FEEDBACK_BUCKET.delete(k); } catch {}
    }
  };
  const storageFail = () => json({ ok: false, code: 'STORAGE_FAILED', error: '存储失败，请稍后重试' }, 500);
  if (files.length) {
    // 没绑 R2（FEEDBACK_BUCKET）：明确告诉用户附件暂不可用，文字反馈不受影响
    if (!env.FEEDBACK_BUCKET)
      return json({ ok: false, code: 'ATTACH_DISABLED', error: '本站暂未开启附件上传（存储未绑定），请去掉附件只提交文字，或把截图发到联系方式里' }, 503);
    try {
      for (const f of files) {
        const type = f.type || '';
        const ext =
          (String(f.name || '').split('.').pop() || 'bin').replace(/[^a-z0-9]/gi, '').slice(0, 8) ||
          'bin';
        const key = `fb/${id}/${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
        if(request.signal.aborted)throw new ResourceError(408,'上传超时，请重试');
        const write=env.FEEDBACK_BUCKET.put(key, f.stream(), {httpMetadata:{contentType:type}});
        try{await rlWithTimeout(write,5000);}catch(e){
          // A timed-out put may still finish; remove that late object too.
          void Promise.resolve(write).then(()=>env.FEEDBACK_BUCKET.delete(key)).catch(()=>{});throw e;
        }
        uploaded.push(key);
        attachments.push({ key, type, name: String(f.name || '').slice(0, 80), size: f.size });
      }
    } catch {
      await cleanup();
      return storageFail();
    }
  }

  const record = {
    id,
    message: message.slice(0, msgMax),
    kind,
    link,
    contact,
    page,
    attachments,
    ua: (request.headers.get('user-agent') || '').slice(0, 200),
    ip: clientIp,
    geo: {
      country: (originalRequest.cf && originalRequest.cf.country) || '',
      region: (originalRequest.cf && originalRequest.cf.region) || '',
      city: (originalRequest.cf && originalRequest.cf.city) || '',
    },
    time: new Date().toISOString(),
  };
  try {
    if(request.signal.aborted)throw new ResourceError(408,'上传超时，请重试');
    const write=env.FEEDBACK_KV.put(id,JSON.stringify(record));
    try{await rlWithTimeout(write,5000);}catch(e){
      void Promise.resolve(write).then(()=>env.FEEDBACK_KV.delete?.(id)).catch(()=>{});throw e;
    }
  } catch {
    await cleanup();
    return storageFail();
  }
  return json({ ok: true });
}


async function handleFeedbackList(request, env) {
  const url = new URL(request.url);
  if (!(await isAdmin(request, env))) return json({ ok: false, error: '无权访问' }, 403);
  if (!env.FEEDBACK_KV) return json({ ok: false, error: '未绑定 KV' }, 500);
  const items = [];
  for (const prefix of ['fb_', 'feedback_']) {
    const listed = await env.FEEDBACK_KV.list({ prefix });
    for (const k of listed.keys) {
      try {
        const v = await env.FEEDBACK_KV.get(k.name);
        if (!v) continue;
        const it = JSON.parse(v);
        // 快手站旧版记录：key 是 feedback_<id>，时间字段叫 ts，没有 page
        if (prefix === 'feedback_') {
          if (!it.time && it.ts) it.time = new Date(Number(it.ts)).toISOString();
          if (!it.page || !/^https?:/.test(String(it.page))) it.page = 'https://kuaishoujiexi.pages.dev/';
          it.id = String(it.id || k.name.slice('feedback_'.length));
        }
        items.push(it);
      } catch {}
    }
  }
  items.sort((a, b) => String(b.time || '').localeCompare(String(a.time || '')));
  return json({ ok: true, count: items.length, items });
}

async function handleFeedbackDelete(request, env) {
  const url = new URL(request.url);
  if (!(await isAdmin(request, env))) return json({ ok: false, error: '无权访问' }, 403);
  if (!env.FEEDBACK_KV) return json({ ok: false, error: '未绑定 KV' }, 500);
  const id = url.searchParams.get('id') || '';
  if (!/^fb_[a-z0-9_]+$/i.test(id)) return json({ ok: false, error: '参数错误' }, 400);
  try {
    const v = (await env.FEEDBACK_KV.get(id)) || (await env.FEEDBACK_KV.get('feedback_' + id));
    if (v) {
      const rec = JSON.parse(v);
      if (env.FEEDBACK_BUCKET && Array.isArray(rec.attachments)) {
        for (const a of rec.attachments) {
          try {
            await env.FEEDBACK_BUCKET.delete(a.key);
          } catch {}
        }
      }
    }
  } catch {}
  await env.FEEDBACK_KV.delete(id);
  await env.FEEDBACK_KV.delete('feedback_' + id); // 快手旧版记录
  return json({ ok: true });
}

async function handleFeedbackFile(request, env) {
  const url = new URL(request.url);
  if (!(await isAdmin(request, env))) return new Response('无权访问', { status: 403 });
  if (!env.FEEDBACK_BUCKET) return new Response('未绑定存储', { status: 500 });
  const m = url.pathname.match(/^\/api\/fb-file\/(.+)$/);
  const key = m ? decodeURIComponent(m[1]) : '';
  if (!key.startsWith('fb/') || key.includes('..')) return new Response('参数错误', { status: 400 });
  const obj = await env.FEEDBACK_BUCKET.get(key);
  if (!obj) return new Response('文件不存在', { status: 404 });
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  // 附件是用户上传的：禁止嗅探、沙箱化；旧数据里不在白名单的类型（如 SVG）一律按附件下载，不在本站域名下渲染
  if (!SAFE_ATTACH_TYPE.test(headers.get('content-type') || '')) {
    headers.set('Content-Type', 'application/octet-stream');
    headers.set('Content-Disposition', 'attachment');
  }
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Cache-Control', 'private, max-age=3600');
  return new Response(obj.body, { headers });
}

const ADMIN_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>反馈管理</title>
<style>
*{box-sizing:border-box}body{margin:0;font-family:-apple-system,"PingFang SC",sans-serif;background:#f7f7f8;color:#222}
.wrap{max-width:640px;margin:0 auto;padding:16px 14px 60px}
h1{font-size:20px;margin:8px 0 4px}h1 span{font-size:13px;color:#888;font-weight:400}
.fb{background:#fff;border-radius:12px;padding:12px 14px;margin-top:12px;box-shadow:0 2px 8px rgba(0,0,0,.05)}
.fb .meta{font-size:12px;color:#999;margin-bottom:6px}
.fb .site{font-size:11px;color:#ff2442;font-weight:600}
.fb .msg{font-size:14px;line-height:1.7;white-space:pre-wrap;word-break:break-word}
.fb button{margin-top:8px;background:#f0f0f2;border:none;border-radius:8px;padding:8px 16px;font-size:13px;color:#c00}
.empty{text-align:center;color:#aaa;margin-top:40px;font-size:14px}
</style></head>
<body><div class="wrap">
<h1>用户反馈 <span id="count"></span></h1>
<div style="margin:6px 0 4px"><a href="/dashboard" id="dashLink" style="font-size:13px;color:#FE2C55">📊 数据总览</a></div>
 <a href="#" id="logoutLink" style="font-size:13px;color:#999;margin-left:10px">退出登录</a>
<script>document.getElementById('logoutLink').onclick = function(e){ e.preventDefault(); fetch('/api/admin/logout', { method: 'POST' }).then(function(){ location.reload(); }); };</script>
<div id="list">加载中…</div>
</div><script>
const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const COUNTRY_ZH = {CN:'中国',US:'美国',JP:'日本',KR:'韩国',HK:'香港',TW:'台湾',MO:'澳门',SG:'新加坡',GB:'英国',DE:'德国',FR:'法国',IT:'意大利',ES:'西班牙',CA:'加拿大',AU:'澳大利亚',NZ:'新西兰',RU:'俄罗斯',IN:'印度',BR:'巴西',MX:'墨西哥',AR:'阿根廷',KR:'韩国',TH:'泰国',MY:'马来西亚',ID:'印度尼西亚',PH:'菲律宾',VN:'越南',TR:'土耳其',AE:'阿联酋',SA:'沙特',EG:'埃及',ZA:'南非',NL:'荷兰',SE:'瑞典',NO:'挪威',FI:'芬兰',DK:'丹麦',PL:'波兰',UA:'乌克兰',CH:'瑞士',AT:'奥地利',BE:'比利时',IE:'爱尔兰',PT:'葡萄牙',GR:'希腊',CZ:'捷克',HU:'匈牙利',RO:'罗马尼亚',IL:'以色列',KZ:'哈萨克斯坦'};
function geoName(it){
  const g = it.geo || {};
  if(!g.country && !g.region && !g.city) return '';
  const c = COUNTRY_ZH[g.country] || g.country || '';
  return [c, g.region, g.city].filter(Boolean).join('·');
}
const siteName = (p) => {
  try {
    const h = new URL(p).hostname.toLowerCase();
    if (h.includes('tiktok')) return 'TikTok站';
    if (h.includes('xiaohongshu')) return '小红书站';
    if (h.includes('douyin')) return '抖音站';
    if (h.includes('youtube')) return 'YouTube站';
    if (h.includes('bilibili')) return 'B站站';
    if (h.includes('kuaishou')) return '快手站';
    if (h.includes('weibo')) return '微博站';
    if (h.includes('deepseek')) return 'DeepSeek站';
    return h;
  } catch { return ''; }
};
async function load() {
  const box = document.getElementById('list');
  try {
    const r = await fetch('/api/feedback/list');
    const j = await r.json();
    if (!j.ok) { box.innerHTML = '<div class="empty">加载失败：' + esc(j.error) + '</div>'; return; }
    document.getElementById('count').textContent = '共 ' + j.count + ' 条';
    if (!j.items.length) { box.innerHTML = '<div class="empty">暂无反馈</div>'; return; }
    box.innerHTML = '';
    for (const it of j.items) {
      const d = document.createElement('div');
      d.className = 'fb';
      const t = new Date(it.time).toLocaleString('zh-CN', { hour12: false });
      d.innerHTML = '<div class="meta"><span class="site">[' + esc(siteName(it.page)) + ']</span> ' + esc(t) + (it.contact ? ' · ' + esc(it.contact) : '') + (it.ip ? ' · IP: ' + esc(it.ip) : '') + (geoName(it) ? ' (' + esc(geoName(it)) + ')' : '') + '</div>' +
        (it.kind ? '<div class="kind" style="font-size:12px;color:#ff8a00;margin-bottom:4px">【' + esc(it.kind) + '】</div>' : '') +
        '<div class="msg">' + esc(it.message) + '</div>' +
        (it.link ? '<div class="link" style="font-size:12px;color:#888;margin-top:6px;white-space:pre-wrap;word-break:break-all">当前输入：' + esc(it.link) + '</div>' : '');
      const copyBtn = document.createElement('button');
      copyBtn.textContent = '📋 复制文本';
      copyBtn.style.cssText = 'margin-top:8px;background:#f0f0f2;border:none;border-radius:8px;padding:8px 16px;font-size:13px;color:#333;cursor:pointer';
      copyBtn.onclick = function(){
        const txt = it.message || '';
        const done = function(){ copyBtn.textContent = '✅ 已复制'; setTimeout(function(){ copyBtn.textContent = '📋 复制文本'; }, 1500); };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(txt).then(done).catch(function(){ alert('复制失败'); });
        } else { alert('当前浏览器不支持一键复制'); }
      };
      d.appendChild(copyBtn);
      if (it.attachments && it.attachments.length) {
        const att = document.createElement('div');
        for (const a of it.attachments) {
          const src = '/api/fb-file/' + encodeURIComponent(a.key);
          const fname = esc(String(a.name || 'attachment'));
          if (String(a.type || '').startsWith('image/')) {
            att.innerHTML += '<img src="' + src + '" style="max-width:100%;border-radius:8px;margin-top:8px;display:block" loading="lazy">';
          } else {
            att.innerHTML += '<video src="' + src + '" controls playsinline style="max-width:100%;border-radius:8px;margin-top:8px;display:block"></video>';
          }
          att.innerHTML += '<a href="' + src + '" download="' + fname + '" style="display:inline-block;margin-top:6px;background:#f0f0f2;border-radius:8px;padding:8px 16px;font-size:13px;color:#333;text-decoration:none">⬇ 下载</a>';
        }
        d.appendChild(att);
      }
      const btn = document.createElement('button');
      btn.textContent = '删除';
      btn.onclick = async () => {
        if (!confirm('删除这条反馈？')) return;
        let r = null, j = null;
        try { r = await fetch('/api/feedback?id=' + encodeURIComponent(it.id), { method: 'DELETE' }); j = await r.json().catch(() => null); } catch (e) {}
        if (r && (r.status === 401 || r.status === 403)) { alert('登录已过期，请重新登录'); location.href = '/admin'; return; }
        if (!r || !r.ok || !j || !j.ok) { alert('删除失败：' + ((j && j.error) || (r ? 'HTTP ' + r.status : '网络错误'))); return; }
        load();
      };
      d.appendChild(btn);
      box.appendChild(d);
    }
  } catch (e) { box.innerHTML = '<div class="empty">网络错误</div>'; }
}
load();
<\/script></body></html>`;

const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>数据总览</title>
<style>
*{box-sizing:border-box}body{margin:0;font-family:-apple-system,"PingFang SC",sans-serif;background:#0f0f13;color:#f1f1f3}
.wrap{max-width:640px;margin:0 auto;padding:20px 16px 60px}
h1{font-size:22px;margin:10px 0 4px}h1 span{font-size:13px;color:#9a9aa3;font-weight:400}
.sub{font-size:13px;color:#9a9aa3;margin-bottom:16px}
h2{font-size:16px;margin:24px 0 12px;color:#f1f1f3}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.card{background:#1a1a21;border-radius:16px;padding:20px 16px;text-align:center;box-shadow:0 4px 20px rgba(0,0,0,.35)}
.card .name{font-size:14px;color:#9a9aa3;margin-bottom:8px}
.card .num{font-size:36px;font-weight:800}
.card .unit{font-size:12px;color:#9a9aa3;margin-top:4px}
.total{margin-top:12px;background:linear-gradient(135deg,#FE2C55,#ff6b4a);border-radius:16px;padding:18px;text-align:center}
.total .num{font-size:32px;font-weight:800}
.total .label{font-size:13px;opacity:.85;margin-top:4px}
.panel{background:#1a1a21;border-radius:16px;padding:18px 16px;margin-top:12px;box-shadow:0 4px 20px rgba(0,0,0,.35)}
.pie-wrap{display:flex;align-items:center;gap:18px;justify-content:center;flex-wrap:wrap}
#pie{width:150px;height:150px;border-radius:50%;flex-shrink:0}
#geoPie{width:150px;height:150px;border-radius:50%;flex-shrink:0}
.legend{font-size:13px;line-height:2}
.legend .dot{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:6px}
.bar-row{margin-bottom:12px}
.bar-row .blabel{font-size:13px;margin-bottom:5px;display:flex;justify-content:space-between}
.bar-track{background:#2a2a34;border-radius:8px;height:22px;overflow:hidden}
.bar-fill{height:100%;border-radius:8px;transition:width .5s;min-width:2px}
.refresh{margin-top:16px;text-align:center}
.refresh button{background:#2a2a34;border:none;border-radius:12px;padding:12px 32px;font-size:14px;color:#f1f1f3;cursor:pointer}
.err{text-align:center;color:#ff8ba0;margin-top:20px;font-size:14px}
</style></head>
<body><div class="wrap">
<h1>📊 数据总览 <span id="time"></span></h1>
<div class="sub">各站解析次数统计（仅成功计数）</div>
<div class="grid" id="grid"><div class="err">加载中…</div></div>
<div class="total" id="total" style="display:none"><div class="num" id="totalNum">0</div><div class="label">累计解析</div></div>

<h2>🥧 占比</h2>
<div class="panel"><div class="pie-wrap">
<div id="pie"></div>
<div class="legend" id="pieLegend"></div>
</div></div>

<h2>📊 柱状对比</h2>
<div class="panel" id="barChart"></div>

<h2>🌍 解析者地区分布</h2>
<div class="panel"><div class="pie-wrap">
<div id="geoPie"></div>
<div class="legend" id="geoLegend"></div>
</div></div>
<div class="panel" id="geoBars" style="margin-top:12px"></div>

<h2>🕐 最近解析者</h2>
<div class="panel" id="histList"><div style="color:#9a9aa3;font-size:13px;text-align:center">加载中…</div></div>

<div class="refresh"><button onclick="load()">🔄 刷新</button></div>
</div><script>
const COLORS = ['#FE2C55','#25F4EE','#FFC107','#9C27B0','#FF7A1A','#4CAF50'];
const COUNTRY_ZH = {CN:'中国',US:'美国',JP:'日本',KR:'韩国',HK:'香港',TW:'台湾',MO:'澳门',SG:'新加坡',GB:'英国',DE:'德国',FR:'法国',IT:'意大利',ES:'西班牙',CA:'加拿大',AU:'澳大利亚',NZ:'新西兰',RU:'俄罗斯',IN:'印度',BR:'巴西',MX:'墨西哥',TH:'泰国',MY:'马来西亚',ID:'印度尼西亚',PH:'菲律宾',VN:'越南',TR:'土耳其',AE:'阿联酋',XX:'未知'};
async function load(){
  const grid = document.getElementById('grid');
  try{
    const r = await fetch('/api/stats-all');
    const j = await r.json();
    if(!j.ok){ grid.innerHTML = '<div class="err">加载失败：' + (j.error || '未知错误') + '</div>'; return; }
    const sites = j.sites;
    grid.innerHTML = '';
    let sum = 0;
    sites.forEach(function(s, i){
      sum += s.count;
      const d = document.createElement('div');
      d.className = 'card';
      d.innerHTML = '<div class="name">' + s.name + '</div><div class="num" style="color:' + COLORS[i % COLORS.length] + '">' + s.count + '</div><div class="unit">次解析</div>';
      grid.appendChild(d);
    });
    document.getElementById('totalNum').textContent = sum;
    document.getElementById('total').style.display = 'block';
    document.getElementById('time').textContent = new Date().toLocaleString('zh-CN', {hour12:false});
    renderPie(sites, sum);
    renderBars(sites);
    loadGeo();
    loadHistory();
  }catch(e){ grid.innerHTML = '<div class="err">网络错误</div>'; }
}
function escH(s){ return String(s || '').replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
async function loadHistory(){
  const box = document.getElementById('histList');
  try{
    const r = await fetch('/api/parse-history');
    const j = await r.json();
    if(!j.ok || !j.items || !j.items.length){ box.innerHTML = '<div style="color:#9a9aa3;font-size:13px;text-align:center">暂无数据（新解析才会记录）</div>'; return; }
    box.innerHTML = '';
    j.items.slice(0, 20).forEach(function(h){
      const geo = [COUNTRY_ZH[h.cc] || h.cc || '', h.region || '', h.city || ''].filter(Boolean).join('·');
      const time = new Date(h.t).toLocaleString('zh-CN', {hour12:false});
      const row = document.createElement('div');
      row.style.cssText = 'padding:10px 0;border-bottom:1px solid #2a2a34;line-height:1.8';
      const dev = h.dev ? escH(String(h.dev)) : '';
      row.innerHTML = '<div style="font-size:14px"><b>' + escH(h.ip || '未知IP') + '</b>' + (geo ? ' <span style="color:#9a9aa3;font-size:13px">(' + escH(geo) + ')</span>' : '') + '</div>' +
        '<div style="color:#9a9aa3;font-size:12px">' + escH(h.site) + ' · ' + escH(time) + '</div>' +
        (dev ? '<div style="color:#7a7a85;font-size:11px;word-break:break-all">设备ID: ' + dev + '</div>' : '');
      box.appendChild(row);
    });
  }catch(e){ box.innerHTML = '<div style="color:#9a9aa3;font-size:13px;text-align:center">加载失败</div>'; }
}
async function loadGeo(){
  try{
    const r = await fetch('/api/geo-stats');
    const j = await r.json();
    if(!j.ok) return;
    const byCountry = j.byCountry || {};
    const entries = Object.keys(byCountry).map(function(cc){ return {cc:cc, n:byCountry[cc]}; })
      .sort(function(a,b){ return b.n - a.n; });
    const sum = entries.reduce(function(a,e){ return a + e.n; }, 0);
    renderGeoPie(entries, sum);
    renderGeoBars(entries);
  }catch(e){}
}
function geoZh(cc){ return COUNTRY_ZH[cc] || cc; }
const GEO_COLORS = ['#FE2C55','#25F4EE','#FFC107','#9C27B0','#4CAF50','#FF9800','#03A9F4','#E91E63','#8BC34A','#FF5722'];
function renderGeoPie(entries, sum){
  const pie = document.getElementById('geoPie');
  const legend = document.getElementById('geoLegend');
  if(!sum){ pie.style.background = '#2a2a34'; legend.innerHTML = '<div style="color:#9a9aa3">暂无数据（新解析才会统计）</div>'; return; }
  let acc = 0, parts = [], html = '';
  entries.slice(0, 10).forEach(function(e, i){
    const pct = e.n / sum * 100;
    parts.push(GEO_COLORS[i % GEO_COLORS.length] + ' ' + acc + '% ' + (acc + pct) + '%');
    acc += pct;
    html += '<div><span class="dot" style="background:' + GEO_COLORS[i % GEO_COLORS.length] + '"></span>' + geoZh(e.cc) + ' ' + e.n + '次 (' + pct.toFixed(1) + '%)</div>';
  });
  pie.style.background = 'conic-gradient(' + parts.join(',') + ')';
  legend.innerHTML = html;
}
function renderGeoBars(entries){
  const box = document.getElementById('geoBars');
  if(!entries.length){ box.innerHTML = '<div style="color:#9a9aa3;font-size:13px;text-align:center">暂无数据</div>'; return; }
  const max = entries[0].n;
  box.innerHTML = '';
  entries.slice(0, 15).forEach(function(e, i){
    const w = Math.max(2, e.n / max * 100);
    const row = document.createElement('div');
    row.className = 'bar-row';
    row.innerHTML = '<div class="blabel"><span>' + geoZh(e.cc) + '</span><span>' + e.n + '次</span></div>' +
      '<div class="bar-track"><div class="bar-fill" style="width:' + w + '%;background:' + GEO_COLORS[i % GEO_COLORS.length] + '"></div></div>';
    box.appendChild(row);
  });
}
function renderPie(sites, sum){
  const pie = document.getElementById('pie');
  const legend = document.getElementById('pieLegend');
  if(!sum){ pie.style.background = '#2a2a34'; legend.innerHTML = '<div style="color:#9a9aa3">暂无数据</div>'; return; }
  let acc = 0, parts = [], html = '';
  sites.forEach(function(s, i){
    const pct = s.count / sum * 100;
    parts.push(COLORS[i % COLORS.length] + ' ' + acc + '% ' + (acc + pct) + '%');
    acc += pct;
    html += '<div><span class="dot" style="background:' + COLORS[i % COLORS.length] + '"></span>' + s.name + ' ' + s.count + '次 (' + pct.toFixed(1) + '%)</div>';
  });
  pie.style.background = 'conic-gradient(' + parts.join(',') + ')';
  legend.innerHTML = html;
}
function renderBars(sites){
  const box = document.getElementById('barChart');
  const max = Math.max.apply(null, sites.map(function(s){ return s.count; }).concat([1]));
  box.innerHTML = '';
  sites.forEach(function(s, i){
    const w = Math.max(2, s.count / max * 100);
    const row = document.createElement('div');
    row.className = 'bar-row';
    row.innerHTML = '<div class="blabel"><span>' + s.name + '</span><span>' + s.count + '次</span></div>' +
      '<div class="bar-track"><div class="bar-fill" style="width:' + w + '%;background:' + COLORS[i % COLORS.length] + '"></div></div>';
    box.appendChild(row);
  });
}
load();
<\/script></body></html>`;



async function handleParseHistory(request, env) {
  const url = new URL(request.url);
  if (!(await isAdmin(request, env))) return json({ ok: false, error: '无权访问' }, 403);
  const siteNames = { tiktok: 'TikTok站', xhs: '小红书站', douyin: '抖音站', youtube: 'YouTube站', bilibili: 'B站站', kuaishou: '快手站' };
  const all = [];
  if (env.FEEDBACK_KV) {
    for (const site of Object.keys(siteNames)) {
      try {
        const raw = await env.FEEDBACK_KV.get('parsehist_' + site);
        const hist = raw ? JSON.parse(raw) : [];
        if (Array.isArray(hist)) for (const h of hist) all.push({ site: siteNames[site], ...h });
      } catch {}
    }
  }
  all.sort((a, b) => (b.t || 0) - (a.t || 0));
  return json({ ok: true, items: all.slice(0, 50) });
}

/* ================= 解析者归属地分布 ================= */
async function handleGeoStats(request, env) {
  const url = new URL(request.url);
  if (!(await isAdmin(request, env))) return json({ ok: false, error: '无权访问' }, 403);
  const byCountry = {};
  const bySite = { tiktok: {}, xhs: {}, douyin: {}, youtube: {}, bilibili: {}, kuaishou: {} };
  if (env.FEEDBACK_KV) {
    try {
      const listed = await env.FEEDBACK_KV.list({ prefix: 'geoparse_' });
      for (const k of listed.keys) {
        const m = k.name.match(/^geoparse_(tiktok|xhs|douyin|youtube|bilibili|kuaishou)_([A-Z]{2})$/);
        if (!m) continue;
        const n = Number((await env.FEEDBACK_KV.get(k.name)) || 0);
        if (!n) continue;
        const site = m[1], cc = m[2];
        byCountry[cc] = (byCountry[cc] || 0) + n;
        bySite[site][cc] = (bySite[site][cc] || 0) + n;
      }
    } catch {}
  }
  return json({ ok: true, byCountry, bySite });
}


/* ================= 每日解析配额 ================= */
async function handleParseQuota(request, env) {
  const DAILY_LIMIT = RL_DAILY_LIMIT;
  const used = await rateUsed(env, 'youtube', request.headers.get('cf-connecting-ip') || '');
  if (used === null) return json({ok:false,error:RL_BUSY.msg},503);
  return json(christmasUnlimited(rlDate())
    ? { ok: true, unlimited: true, limit: null, used, remaining: null }
    : { ok: true, limit: DAILY_LIMIT, used, remaining: Math.max(0, DAILY_LIMIT - used) });
}

/* ================= 数据总览 ================= */
async function handleStatsAll(request, env) {
  const url = new URL(request.url);
  if (!(await isAdmin(request, env))) return json({ ok: false, error: '无权访问' }, 403);
  const sites = [
    { key: 'stats_parse_tiktok', name: 'TikTok站' },
    { key: 'stats_parse_xhs', name: '小红书站' },
    { key: 'stats_parse_douyin', name: '抖音站' },
    { key: 'stats_parse_youtube', name: 'YouTube站' },
    { key: 'stats_parse_bilibili', name: 'B站站' },
    { key: 'stats_parse_kuaishou', name: '快手站' },
  ];
  const result = [];
  for (const s of sites) {
    let n = 0;
    if (env.FEEDBACK_KV) {
      try { n = Number((await env.FEEDBACK_KV.get(s.key)) || 0); } catch {}
    }
    result.push({ name: s.name, count: n });
  }
  return json({ ok: true, sites: result });
}

/* ================= 1080P 直连 InnerTube（多客户端轮换，拿高清无声流 + 音频，给浏览器合并用） ================= */
const YT_CLIENTS = [
  { key: 'vr', name: 'ANDROID_VR', id: 28, version: '1.62.27',
    ua: 'com.google.android.apps.youtube.vr.oculus/1.62.27 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
    extra: { deviceMake: 'Oculus', deviceModel: 'Quest 3', androidSdkVersion: 32, osName: 'Android', osVersion: '12L' } },
  { key: 'ios', name: 'IOS', id: 5, version: '20.10.4',
    ua: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
    extra: { deviceMake: 'Apple', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.3.2.22D82' } },
  { key: 'android', name: 'ANDROID', id: 3, version: '20.10.38',
    ua: 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip',
    extra: { androidSdkVersion: 34, osName: 'Android', osVersion: '14' } },
];
// 带 Cookie 时只试这些客户端。ANDROID / IOS / ANDROID_VR 不吃网页登录态，
// 带上 YT_COOKIES 会得到没有 playabilityStatus 的错误体（tried 里是 +ck:none），帮不上忙。
const YT_COOKIE_CLIENTS = [
  { key: 'mweb', name: 'MWEB', id: 2, version: '2.20260708.05.00',
    ua: 'Mozilla/5.0 (iPad; CPU OS 16_7_10 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1,gzip(gfe)',
    extra: {} },
  { key: 'tv', name: 'TVHTML5', id: 7, version: '7.20260707.07.00',
    ua: 'Mozilla/5.0 (ChromiumStylePlatform) Cobalt/25.lts.30.1034943-gold (unlike Gecko), Unknown_TV_Unknown_0/Unknown (Unknown, Unknown)',
    extra: {} },
  { key: 'web', name: 'WEB', id: 1, version: '2.20260708.00.00',
    ua: UA_PC,
    extra: {} },
];
const YT_UA = Object.fromEntries(YT_CLIENTS.concat(YT_COOKIE_CLIENTS).map((c) => [c.key, c.ua]));
const YT_CLIENT_BY_KEY = Object.fromEntries(YT_CLIENTS.concat(YT_COOKIE_CLIENTS).map((c) => [c.key, c]));
const YT_COOKIE_KEYS = new Set(YT_COOKIE_CLIENTS.map((c) => c.key));
// 机器人墙重试时先打曾经能出 720P 的 IOS，再打另外两个匿名客户端。
const YT_BOT_RETRY_CLIENTS = [YT_CLIENTS[1], YT_CLIENTS[2], YT_CLIENTS[0]];

let ytVisitorCache = '';
// opts.cookie：带登录态取 visitor 时把 Cookie 一并带上，避免匿名 visitor 和会话对不上。
// opts.force：机器人墙重试必须重新取，不能复用上一轮可能已经被标脏的 visitor。
async function ytVisitorData(opts = {}) {
  const cookie = opts.cookie || '';
  if (!opts.force && !cookie && ytVisitorCache) return ytVisitorCache;
  try {
    const headers = { 'User-Agent': UA_PC };
    if (cookie) headers.Cookie = cookie;
    const r = await fetch('https://www.youtube.com/sw.js_data', { headers });
    const t = await r.text();
    const m = t.match(/"(Cg[A-Za-z0-9_%-]{20,})"/);
    const vd = m ? decodeURIComponent(m[1]) : '';
    if (!cookie) ytVisitorCache = vd;
    return vd;
  } catch {
    if (!cookie) ytVisitorCache = '';
    return '';
  }
}

// YouTube 用同一个 status=LOGIN_REQUIRED 表示两件事，必须看 reason：
//   「Sign in to confirm you're not a bot」→ 机器人校验（BOT_CHECK）
//   「Sign in to confirm your age」/「inappropriate for some users」/ desktopLegacyAgeGateReason → 登录或年龄墙
export function classifyPlayability(ps) {
  const status = String(ps?.status || '');
  const reason = String(ps?.reason || '');
  const messages = Array.isArray(ps?.messages) ? ps.messages.map((x) => String(x)).join(' ') : '';
  const sub = ps?.errorScreen?.playerErrorMessageRenderer?.subreason;
  const subText = typeof sub?.simpleText === 'string'
    ? sub.simpleText
    : (Array.isArray(sub?.runs) ? sub.runs.map((r) => r?.text || '').join('') : '');
  const text = reason + '\n' + messages + '\n' + subText;
  const bot = /not a bot|not a robot|confirm you.?re not a bot|unusual traffic|机器人/i.test(text);
  const age = (ps?.desktopLegacyAgeGateReason != null && ps.desktopLegacyAgeGateReason !== 0)
    || /inappropriate for some users|confirm your age|age[- ]restricted|年龄限制|确认你的年龄|确认您的年龄/i.test(text)
    || status === 'AGE_CHECK_REQUIRED'
    || status === 'AGE_VERIFICATION_REQUIRED';
  if (status === 'OK') return { kind: 'ok', status, reason, age: false };
  if (bot && !age) return { kind: 'bot', status, reason, age: false };
  if (age || status === 'LOGIN_REQUIRED') return { kind: 'login', status, reason, age: !!age };
  return { kind: 'other', status, reason, age: false };
}

// 接受三种写法，方便从浏览器或扩展粘贴。不记录、不回传原文。
export function normalizeCookieHeader(raw) {
  const text = String(raw || '').replace(/^\uFEFF/, '').trim();
  if (!text) return '';
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const data = JSON.parse(text);
      const list = Array.isArray(data) ? data : (data.cookies || data.cookie || []);
      if (Array.isArray(list) && list.length) {
        const pairs = [];
        for (const c of list) {
          const name = c && (c.name || c.key);
          if (!name || c.value == null) continue;
          pairs.push(String(name).trim() + '=' + String(c.value));
        }
        if (pairs.length) return pairs.join('; ');
      }
    } catch { /* 不是 JSON 就按文本 Cookie 解析 */ }
  }
  if (text.includes('\t') || text.startsWith('#')) {
    const pairs = [];
    for (const line of text.split(/\r?\n/)) {
      let s = line.trim();
      if (!s) continue;
      if (s.startsWith('#HttpOnly_')) s = s.slice('#HttpOnly_'.length);
      else if (s.startsWith('#')) continue;
      const cols = s.split('\t');
      if (cols.length < 7) continue;
      const name = cols[5].trim();
      const value = cols.slice(6).join('\t');
      if (!name) continue;
      pairs.push(name + '=' + value);
    }
    if (pairs.length) return pairs.join('; ');
  }
  return text.replace(/[\r\n]+/g, ' ').replace(/\s*;\s*/g, '; ').replace(/;\s*$/, '').trim();
}

// PREF=hl=zh-CN&gl=CN… 登录态请求沿用账号地区，避免写死 gl=US 把可播会话打成 UNPLAYABLE。
function cookieLocale(cookieHeader) {
  const pref = cookieMap(cookieHeader).PREF || '';
  if (!pref) return {};
  let text = pref;
  try { text = decodeURIComponent(pref); } catch { /* PREF 不一定带百分号编码 */ }
  const hl = (text.match(/(?:^|[?&\s])hl=([A-Za-z0-9-]+)/i) || [])[1] || '';
  const gl = (text.match(/(?:^|[?&\s])gl=([A-Za-z]{2})/i) || [])[1] || '';
  const out = {};
  if (hl) out.hl = hl;
  if (gl) out.gl = gl.toUpperCase();
  return out;
}

function cookieMap(header) {
  const map = Object.create(null);
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k && map[k] == null) map[k] = v;
  }
  return map;
}

async function sha1Hex(text) {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Authorization: SAPISIDHASH <ts>_<sha1(ts + " " + SAPISID + " " + origin)>
// 同时带上 1P / 3P（有对应 Cookie 才生成）。SAPISID 缺失时用 __Secure-3PAPISID 顶上。
export async function ytSapiSidAuthorization(cookieHeader, origin = 'https://www.youtube.com', nowSec) {
  const map = cookieMap(cookieHeader);
  const sapisid = map.SAPISID || map['__Secure-3PAPISID'] || '';
  const one = map['__Secure-1PAPISID'] || '';
  const three = map['__Secure-3PAPISID'] || '';
  const ts = String(nowSec != null ? nowSec : Math.floor(Date.now() / 1000));
  const parts = [];
  for (const [scheme, sid] of [['SAPISIDHASH', sapisid], ['SAPISID1PHASH', one], ['SAPISID3PHASH', three]]) {
    if (!sid) continue;
    parts.push(scheme + ' ' + ts + '_' + await sha1Hex(ts + ' ' + sid + ' ' + origin));
  }
  return parts.join(' ');
}

async function ytAuthFromEnv(env) {
  const cookie = normalizeCookieHeader(env?.YT_COOKIES || env?.YT_COOKIE || '');
  const poToken = String(env?.YT_PO_TOKEN || env?.YT_POT || '').trim();
  let authorization = '';
  if (cookie) {
    try { authorization = await ytSapiSidAuthorization(cookie); } catch { authorization = ''; }
  }
  return { cookie, poToken, authorization };
}

export function loginRequiredMessage(hasCookies) {
  if (hasCookies) {
    return '这部视频需要已登录的 YouTube 会话（年龄限制或登录墙）。已读取环境变量 YT_COOKIES，但 YouTube 仍返回 LOGIN_REQUIRED：请换一份有效 Cookie（需包含 LOGIN_INFO，以及 SAPISID 或 __Secure-3PAPISID），并确认该账号已通过年龄验证，保存后重新部署。';
  }
  return '这部视频需要已登录的 YouTube 会话（年龄限制或登录墙），当前服务器没有可用的登录 Cookie。请在 Cloudflare Pages 环境变量设置 YT_COOKIES（浏览器里已登录 youtube.com 的 Cookie，可选再设 YT_PO_TOKEN），保存后重新部署。';
}

const YT_BOT_ERROR = 'YouTube 暂时把服务器当成了机器人，这次没有拿到可下载的视频流，过一会再试';

function isAgeLoginReason(reason) {
  return /inappropriate for some users|confirm your age|age[- ]restricted|年龄限制|确认你的年龄|确认您的年龄/i.test(String(reason || ''));
}

export function ytHdFailureBody(state) {
  // 年龄墙优先于机器人墙（有的客户端把年龄限制也报成 bot）。
  // 只有机器人墙、登录原因又不是年龄时，仍然报 BOT_CHECK，避免被空的 LOGIN_REQUIRED 盖掉。
  const age = !!(state?.sawAge || isAgeLoginReason(state?.loginReason));
  if (state?.sawLogin && (age || !state?.sawBot)) {
    const body = {
      ok: false,
      code: 'LOGIN_REQUIRED',
      error: loginRequiredMessage(!!state.cookiesConfigured),
    };
    if (state.loginReason) body.reason = String(state.loginReason).slice(0, 180);
    return body;
  }
  if (state?.sawBot) {
    return { ok: false, code: 'BOT_CHECK', error: YT_BOT_ERROR };
  }
  const other = state?.otherReason ? String(state.otherReason).replace(/\s+/g, ' ').slice(0, 180) : '';
  return {
    ok: false,
    code: 'UNAVAILABLE',
    error: other ? ('没拿到可下载的视频流：' + other) : '没拿到可下载的视频流',
  };
}

async function ytPlayer(vid, c, visitorData, auth) {
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': c.ua,
    'X-YouTube-Client-Name': String(c.id),
    'X-YouTube-Client-Version': c.version,
    Origin: 'https://www.youtube.com',
  };
  if (visitorData) headers['X-Goog-Visitor-Id'] = visitorData;
  if (auth?.cookie) headers.Cookie = auth.cookie;
  if (auth?.authorization) {
    headers.Authorization = auth.authorization;
    headers['X-Origin'] = 'https://www.youtube.com';
    headers['X-Goog-AuthUser'] = '0';
  }
  const loc = auth?.cookie ? cookieLocale(auth.cookie) : {};
  const context = {
    client: {
      clientName: c.name,
      clientVersion: c.version,
      hl: loc.hl || 'en',
      gl: loc.gl || 'US',
      ...(visitorData ? { visitorData } : {}),
      ...c.extra,
    },
  };
  if (auth?.cookie) context.user = { enableSafetyMode: false, lockedSafetyMode: false };
  const body = {
    context,
    videoId: vid, contentCheckOk: true, racyCheckOk: true,
  };
  if (auth?.poToken) body.serviceIntegrityDimensions = { poToken: auth.poToken };
  const r = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', { method: 'POST', headers, body: JSON.stringify(body) });
  return r.json();
}

const HD_TARGET = 1080;
const ITAG_HEIGHT = {
  18: 360, 22: 720, 37: 1080, 59: 480,
  133: 240, 134: 360, 135: 480, 136: 720, 137: 1080,
  298: 720, 299: 1080, 398: 720, 399: 1080,
};

function fmtHeight(f) {
  const h = +f?.height || 0;
  if (h) return h;
  return ITAG_HEIGHT[+f?.itag] || 0;
}

function isAvcMp4(f) {
  const mime = String(f?.mimeType || '');
  return /^video\/mp4/i.test(mime) && /avc1/i.test(mime);
}

// 只要带直链的那一条。signatureCipher 没有 url，不能在这次请求里播。
export function findFormatByItag(player, itag) {
  const want = +itag;
  if (!want) return null;
  const lists = [player?.streamingData?.formats, player?.streamingData?.adaptiveFormats];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const f of list) {
      if (f && +f.itag === want && f.url) return f;
    }
  }
  return null;
}

function isAacMp4(f) {
  const mime = String(f?.mimeType || '');
  // audio/mp4 里只有 AAC（mp4a）能进 iPhone 相册；ec-3 / ac-3 之类也排除。没写 codecs 的老格式按 AAC 处理。
  return /^audio\/mp4/i.test(mime) && (/mp4a/i.test(mime) || !/codecs=/i.test(mime));
}

// 只配 avc1 + AAC：iPhone 相册不认 AV1 / VP9，也不认装在 MP4 里的 Opus。
// 没有 AAC 分离音轨时不退回 webm/Opus，改用渐进式 MP4（itag 18/22 这类，H.264 + AAC 已经合好）。
// 只要有直链就用，不要求 playabilityStatus 一定是 OK——有的响应带着可用流却标了别的状态。
export function pickHdPair(j) {
  const adaptive = (j?.streamingData?.adaptiveFormats || []).filter((f) => f && f.url);
  const progressive = (j?.streamingData?.formats || []).filter((f) => f && f.url);
  const vids = adaptive.filter((f) => isAvcMp4(f) && fmtHeight(f) > 0 && fmtHeight(f) <= HD_TARGET)
    .sort((a, b) => fmtHeight(b) - fmtHeight(a) || (b.bitrate || 0) - (a.bitrate || 0));
  const auds = adaptive.filter(isAacMp4)
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
  let adaptivePair = null;
  if (vids.length && auds.length) {
    const video = vids[0];
    adaptivePair = { video, audio: auds[0], progressive: false, height: fmtHeight(video) };
  }
  const prog = progressive.filter((f) => isAvcMp4(f) && fmtHeight(f) > 0 && fmtHeight(f) <= HD_TARGET)
    .sort((a, b) => fmtHeight(b) - fmtHeight(a) || (b.bitrate || 0) - (a.bitrate || 0));
  let progPair = null;
  if (prog.length) {
    const video = prog[0];
    progPair = { video, audio: null, progressive: true, height: fmtHeight(video) };
  }
  if (adaptivePair && progPair) {
    // 同清晰度优先分离音轨（码率通常更高）；渐进式更高时用渐进式，不要为了“必须成对”丢掉 720/1080。
    return pairBeats(progPair, adaptivePair) ? adaptivePair : progPair;
  }
  return adaptivePair || progPair;
}

function pairBeats(best, hit) {
  if (!hit) return false;
  if (!best) return true;
  if (hit.height !== best.height) return hit.height > best.height;
  if (!!hit.audio !== !!best.audio) return !!hit.audio;
  return (hit.video?.bitrate || 0) > (best.video?.bitrate || 0);
}

function hdSuccessJson(vid, client, j, pair) {
  const v = pair.video;
  const body = {
    ok: true,
    directOk: true,
    videoId: vid,
    client: client.key,
    title: j?.videoDetails?.title || '',
    capped: pair.height < HD_TARGET,
    video: {
      url: v.url,
      height: pair.height,
      width: v.width || 0,
      size: +v.contentLength || 0,
      itag: v.itag,
    },
    progressive: !pair.audio,
  };
  body.audio = pair.audio
    ? { url: pair.audio.url, size: +pair.audio.contentLength || 0, itag: pair.audio.itag }
    : null;
  return json(body);
}

// 匿名轮换先跑（公开视频仍在 ANDROID_VR 第一次成功就返回）。
// 机器人墙且一个直链都没有时，按 ytHdTiming.botRetryDelaysMs 退避再打匿名客户端。
// Cookie 只发给 MWEB / TV / WEB。已经拿到 720P 就不会因为后面的 BOT_CHECK 把结果丢掉。
export const ytHdTiming = {
  botRetryDelaysMs: [400, 1000],
  probeTimeoutMs: 3000,
};

// ---- 直链尾部探测 ----
// Worker 签发的 googlevideo 直链有时只给开头约 1 分钟的字节，再往后就 403（手机合并第一块 ~8MB 音频必失败）。
// 返回直链前，对每条流按已知大小（contentLength）请求最后 1 KB；不知道大小就请求 8 MB 处的 1 KB。
// 只有 401/403/410 算「受限」；网络错误、超时、416、5xx 都算「判断不了」，不拦（不让探测本身把能用的结果丢掉）。
const DIRECT_PROBE_FALLBACK_OFFSET = 8 * 1024 * 1024;
export function directProbeRange(size) {
  const n = +size || 0;
  if (n >= 2048) return 'bytes=' + (n - 1024) + '-' + (n - 1);
  return 'bytes=' + DIRECT_PROBE_FALLBACK_OFFSET + '-' + (DIRECT_PROBE_FALLBACK_OFFSET + 1023);
}
async function probeDirectUrl(url, size, ua, cookie) {
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), ytHdTiming.probeTimeoutMs) : null;
  try {
    const headers = { 'User-Agent': ua || UA_PC, Accept: '*/*', Range: directProbeRange(size) };
    if (cookie) {
      headers.Cookie = cookie;
      headers.Referer = 'https://www.youtube.com/';
      headers.Origin = 'https://www.youtube.com';
    }
    const r = await fetch(url, { headers, signal: ctrl ? ctrl.signal : undefined });
    try { if (r.body) await r.body.cancel(); } catch { /* ignore */ }
    if (r.status === 401 || r.status === 403 || r.status === 410) return { limited: true, status: r.status };
    return { limited: false, status: r.status };
  } catch {
    return { limited: false, status: 0 };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
// 画面和声音（若有）都探一遍；任一条受限就算这组直链受限。
async function probeHdHit(hit, auth) {
  const c = hit.client;
  const cookie = YT_COOKIE_KEYS.has(c.key) && auth.cookie ? auth.cookie : '';
  const streams = [hit.pair.video, hit.pair.audio].filter(Boolean);
  const res = await Promise.all(streams.map((f) => probeDirectUrl(f.url, f.contentLength, c.ua, cookie)));
  const bad = res.find((r) => r.limited);
  return bad ? { ok: false, status: bad.status } : { ok: true };
}
// 受限时只再用 IOS 签一次：实测 ANDROID_VR / TVHTML5 在直链受限时同样受限，白白多两次往返，已去掉。
const YT_DIRECT_FALLBACK_KEYS = ['ios'];
export const DIRECT_LIMITED_MSG = 'YouTube 只让服务器拿到这条视频的开头一小段（直链受限），手机里合并会在中途 403。请改用「服务器合并」。';

function sleepMs(ms) {
  if (!ms) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ytHdOnce(vid, c, visitorData, auth, tried, state) {
  const tag = c.key + (visitorData ? '+vd' : '') + (auth?.cookie ? '+ck' : '');
  let j;
  try {
    j = await ytPlayer(vid, c, visitorData, auth);
  } catch {
    tried.push(tag + ':err');
    return null;
  }
  const kind = classifyPlayability(j?.playabilityStatus);
  const urlCount = [...(j?.streamingData?.formats || []), ...(j?.streamingData?.adaptiveFormats || [])]
    .filter((f) => f && f.url).length;
  const errLabel = j?.error ? 'error' : '';
  tried.push(tag + ':' + (kind.status || errLabel || 'none') + ':' + urlCount + ':' + kind.kind);
  if (kind.kind === 'login') {
    state.sawLogin = true;
    if (kind.age) state.sawAge = true;
    if (!state.loginReason && kind.reason) state.loginReason = kind.reason;
  } else if (kind.kind === 'bot') state.sawBot = true;
  else if (kind.reason && !state.otherReason) state.otherReason = kind.reason;
  const pair = pickHdPair(j);
  if (!pair) return null;
  return { pair, j, client: c };
}

async function runClientList(vid, clients, auth, tried, state, opts = {}) {
  let best = opts.best || null;
  const rounds = opts.rounds == null ? 2 : opts.rounds;
  for (let round = 0; round < rounds; round++) {
    const wantVisitor = !!(opts.withVisitor || round > 0);
    const vd = wantVisitor ? await ytVisitorData({ cookie: opts.visitorCookie || '', force: true }) : '';
    for (const c of clients) {
      const hit = await ytHdOnce(vid, c, vd, auth, tried, state);
      if (!hit) continue;
      if (pairBeats(
        best && { height: best.pair.height, audio: best.pair.audio, video: best.pair.video },
        { height: hit.pair.height, audio: hit.pair.audio, video: hit.pair.video },
      )) best = hit;
      if (best && best.pair.height >= HD_TARGET) return best;
    }
  }
  return best;
}

async function handleYtHd(request, env) {
  const u = new URL(request.url);
  const src = u.searchParams.get('url') || '';
  const m = src.match(/(?:[?&]v=|youtu\.be\/|shorts\/|embed\/|live\/)([A-Za-z0-9_-]{11})/) || src.match(/^([A-Za-z0-9_-]{11})$/);
  if (!m) return json({ ok: false, error: '没找到视频 ID' }, 400);
  const vid = m[1];
  const xrl = await ytExtraTake(request, env, 'hd', vid);
  if (!xrl.ok) {
    const response = json({ ok: false, code: 'RATE_LIMITED', error: xrl.msg }, xrl.status);
    if (xrl.retryAfter) response.headers.set('Retry-After', String(xrl.retryAfter));
    return response;
  }
  const auth = await ytAuthFromEnv(env);
  const tried = [];
  const state = {
    sawLogin: false, sawBot: false, sawAge: false, loginReason: '', otherReason: '',
    cookiesConfigured: !!auth.cookie,
  };
  ytVisitorCache = '';
  const anonAuth = { poToken: auth.poToken };
  let best = await runClientList(vid, YT_CLIENTS, anonAuth, tried, state, { rounds: 2 });
  // 年龄墙重试匿名客户端没有用。只有纯机器人墙、而且现在一个流都没有，才退避重试。
  if (!best && state.sawBot && !state.sawAge) {
    for (const delay of ytHdTiming.botRetryDelaysMs) {
      await sleepMs(delay);
      ytVisitorCache = '';
      best = await runClientList(vid, YT_BOT_RETRY_CLIENTS, anonAuth, tried, state, { rounds: 1, withVisitor: true });
      if (best) break;
    }
  }
  if (auth.cookie && (!best || best.pair.height < HD_TARGET)) {
    const cookieBest = await runClientList(vid, YT_COOKIE_CLIENTS, auth, tried, state, {
      rounds: best ? 1 : 2,
      best,
      visitorCookie: auth.cookie,
    });
    if (cookieBest) best = cookieBest;
  }
  if (best) {
    const probe = await probeHdHit(best, auth);
    if (probe.ok) return hdSuccessJson(vid, best.client, best.j, best.pair);
    tried.push(best.client.key + ':direct' + probe.status);
    for (const key of YT_DIRECT_FALLBACK_KEYS) {
      if (key === best.client.key) continue;
      const c = YT_CLIENT_BY_KEY[key];
      // 匿名客户端绝不附带 Cookie；TV 有 Cookie 时带上（与 runClientList 的规则一致）。
      const cAuth = YT_COOKIE_KEYS.has(key) && auth.cookie ? auth : anonAuth;
      const hit = await ytHdOnce(vid, c, '', cAuth, tried, state);
      if (!hit) continue;
      const p2 = await probeHdHit(hit, auth);
      if (p2.ok) return hdSuccessJson(vid, hit.client, hit.j, hit.pair);
      tried.push(key + ':direct' + p2.status);
    }
    const limited = { ok: false, directOk: false, code: 'DIRECT_LIMITED', error: DIRECT_LIMITED_MSG, tried };
    if ((env.YT_MERGE_TOKEN || '').trim()) limited.serverMerge = true;
    return json(limited, 503);
  }
  const body = ytHdFailureBody(state);
  body.tried = tried;
  // 机器人墙 / 不可播时，前端可以改走已配置的服务器合并，而不是死在手机里的 403。
  if ((env.YT_MERGE_TOKEN || '').trim()) body.serverMerge = true;
  return json(body, body.code === 'LOGIN_REQUIRED' ? 403 : 503);
}

/* ================= 1080P 服务器合并（EC2 yt-dlp + ffmpeg） ================= */
// 前端不直接调 EC2（token 不能进前端），一律经 Pages Worker 中转，
// Worker 用环境变量 YT_MERGE_TOKEN（与 EC2 ~/yt-merge/token.txt 一致）向 EC2 鉴权。
// EC2 任务是异步的：start 立即返回 job_id，前端轮询 status，done 后再拉 file。
// 未配 YT_MERGE_TOKEN 时明确报错，不让请求静默失败。
/* 注意：Cloudflare Worker 不能直接按 IP 调后端（会被 1003 拦截），
   所以这里用 sslip.io 主机名（解析到同一 EC2 IP），不要改回裸 IP。 */
const MERGE_BASE_DEFAULT = 'http://3-129-45-49.sslip.io:30002';
// 给 EC2 yt-dlp 的格式串：只要 H.264(avc1) + AAC(mp4a)，没有就要已合好的 H.264 MP4，最后才放开。
// iPhone 相册不认 AV1(398/399)、VP9，也不认 MP4 里的 Opus。EC2 要读 body.format 才生效（旧版会忽略这个字段）。
export function mergeFormat(quality, mode) {
  const q = +quality || 1080;
  // 最后一段是退路：视频根本没有 H.264 时也要能出文件，不能直接 "Requested format is not available"；
  // 退路产物不是 H.264+AAC 的话，由 status / file 接口识别出来给中文提示（见 mergeCompat）。
  if (mode === 'silent') return `bv*[height<=${q}][vcodec^=avc1]/b[height<=${q}][ext=mp4][vcodec^=avc1]/bv*[height<=${q}]`;
  return `bv*[height<=${q}][vcodec^=avc1]+ba[acodec^=mp4a]/b[height<=${q}][ext=mp4][vcodec^=avc1]/b[ext=mp4]/bv*[height<=${q}]+ba/b`;
}
export const MERGE_NOT_IPHONE_MSG = '服务器合并出来的是 iPhone 相册存不了的格式（{fmt}）。请改点「360P（含声音）」直接下载，或用页面上的「一键下载」在手机里合并。';
function notIphone(fmt) {
  return { ok: false, code: 'MERGE_NOT_IPHONE', error: MERGE_NOT_IPHONE_MSG.replace('{fmt}', fmt) };
}
// EC2 status 里如果带了编码字段就直接用。没有字段返回 null（放行，交给 file 接口看文件头）。
export function mergeCodecVerdict(s) {
  if (!s || typeof s !== 'object') return null;
  const v = String(s.vcodec || s.video_codec || '').toLowerCase();
  const a = String(s.acodec || s.audio_codec || '').toLowerCase();
  const ext = String(s.ext || s.container || '').toLowerCase();
  if (!v && !a && !ext) return null;
  const vOk = !v || /^(avc|h264)/.test(v);
  const aOk = !a || a === 'none' || /^(mp4a|aac)/.test(a);
  const eOk = !ext || /^(mp4|m4v|mov)$/.test(ext);
  if (vOk && aOk && eOk) return { ok: true };
  return { ok: false, fmt: [v, a, ext].filter(Boolean).join(' + ') };
}
function u32(buf, o) {
  return (buf[o] << 24 | buf[o + 1] << 16 | buf[o + 2] << 8 | buf[o + 3]) >>> 0;
}
function fourcc(buf, o) {
  return String.fromCharCode(buf[o], buf[o + 1], buf[o + 2], buf[o + 3]);
}
// 按 ISO BMFF 盒子结构遍历 [from, to) 内的直接子盒子。返回 {type, start, body, end, truncated}。
// end 是盒子声明的结尾（可能超出已读到的 buf），truncated 表示没读全。
function mp4Boxes(buf, from, to) {
  const out = [];
  let o = from;
  while (o + 8 <= to) {
    let size = u32(buf, o);
    const type = fourcc(buf, o + 4);
    let hdr = 8;
    if (size === 1) {
      if (o + 16 > to) break;
      size = u32(buf, o + 8) * 4294967296 + u32(buf, o + 12);
      hdr = 16;
    } else if (size === 0) {
      size = to - o; // 到父盒子 / 文件结尾
    }
    if (size < hdr) break; // 结构坏了，不再往下猜
    const end = o + size;
    out.push({ type, start: o, body: o + hdr, end, truncated: end > buf.length });
    o = end;
  }
  return out;
}
const MP4_BAD_SAMPLE = { av01: 'AV1', vp09: 'VP9', vp08: 'VP8', Opus: 'Opus', fLaC: 'FLAC' };
// hvc1（参数集在 sample entry 里）iPhone 相册可直接存；hev1（参数集在码流里）兼容性不稳，仍按「判断不了」放行不判 ok。
const MP4_GOOD_VIDEO = new Set(['avc1', 'avc3', 'hvc1']);
const MP4_GOOD_AUDIO = new Set(['mp4a']);
// 只读 moov→trak→mdia→minf→stbl→stsd 里每个样本描述条目的格式 fourcc。
// stsd 是 FullBox：盒子头之后（body，一般是起点 +8，64 位 largesize 时 +16）是版本/标志 4 字节、条目数 4 字节，
// 再往后（body+8）是条目；每个条目 = size(4) + 格式(4) + …。
// 标题、udta、mdat 里的文字（如「Chopin Opus 28」）都不会被读到。
function mp4SampleFormats(buf, moov) {
  const lim = Math.min(moov.end, buf.length);
  const formats = [];
  let complete = !moov.truncated;
  const child = (box, type) => mp4Boxes(buf, box.body, Math.min(box.end, buf.length)).filter((b) => b.type === type);
  for (const trak of child(moov, 'trak')) {
    for (const mdia of child(trak, 'mdia')) {
      for (const minf of child(mdia, 'minf')) {
        for (const stbl of child(minf, 'stbl')) {
          for (const stsd of child(stbl, 'stsd')) {
            if (stsd.body + 8 > lim) { complete = false; continue; }
            const count = u32(buf, stsd.body + 4);
            if (count > 16) complete = false; // 只读前 16 个，后面没看到就不能说兼容
            let e = stsd.body + 8;
            for (let i = 0; i < count && i < 16; i++) {
              if (e + 8 > Math.min(stsd.end, buf.length)) { complete = false; break; }
              formats.push(fourcc(buf, e + 4));
              const es = u32(buf, e);
              if (es < 8) { complete = false; break; } // 条目大小坏了，后面的条目读不到
              e += es;
            }
          }
        }
      }
    }
  }
  return { formats, complete };
}
// 看成品开头（最多 512 KB，faststart 的 moov 一般都在里面）：
//  - WebM/Matroska（EBML 头 1A 45 DF A3）→ 不兼容；
//  - MP4：ftyp 兼容品牌里有 av01 → 不兼容；
//    能读到 moov 时解析盒子结构，只看 stsd 样本格式：av01/vp09/vp08/Opus/fLaC → 不兼容；
//    moov 读全了、有 avc1/avc3/hvc1、其余都是 avc1/avc3/hvc1/mp4a → 兼容；
//  - ftyp 盒子本身坏了（size < 8、largesize 不对）→ unknown，放行；
//  - moov 在文件尾（读不到）、没读全且没坏标记、或认不出 → unknown，放行。
export function sniffMergedHead(buf) {
  if (!buf || buf.length < 12) return { kind: 'unknown' };
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return { kind: 'webm', ok: false, fmt: 'WebM' };
  if (fourcc(buf, 4) !== 'ftyp') return { kind: 'unknown' };
  const top = mp4Boxes(buf, 0, buf.length);
  // ftyp 的 size < 8 或 largesize 不对时解析不出盒子：认不出就放行，别让 ftyp.end 抛错变成 502。
  if (!top.length || top[0].type !== 'ftyp') return { kind: 'unknown' };
  const ftyp = top[0];
  const ftypEnd = Math.min(buf.length, ftyp.end);
  for (let o = ftyp.body; o + 4 <= ftypEnd; o += 4) {
    if (o === ftyp.body + 4) continue; // minor_version 不是品牌
    if (fourcc(buf, o) === 'av01') return { kind: 'mp4', ok: false, fmt: 'AV1 MP4' };
  }
  const moov = top.find((b) => b.type === 'moov');
  if (!moov) return { kind: 'mp4' };
  const { formats, complete } = mp4SampleFormats(buf, moov);
  const bad = [...new Set(formats.filter((f) => MP4_BAD_SAMPLE[f]).map((f) => MP4_BAD_SAMPLE[f]))];
  if (bad.length) return { kind: 'mp4', ok: false, fmt: bad.join(' + ') + ' MP4' };
  if (complete && formats.some((f) => MP4_GOOD_VIDEO.has(f)) && formats.every((f) => MP4_GOOD_VIDEO.has(f) || MP4_GOOD_AUDIO.has(f))) {
    return { kind: 'mp4', ok: true };
  }
  return { kind: 'mp4' };
}
// RFC 5987：encodeURIComponent 不转义 ' ( ) *，在 filename* 里要转。
export function rfc5987(s) {
  return encodeURIComponent(s).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}
// Content-Disposition 取文件名：优先 filename*（RFC 5987，UTF-8 百分号编码），再退到 filename。
export function dispositionFilename(cd) {
  const star = /filename\*\s*=\s*([\w-]+)'[^']*'([^;]+)/i.exec(cd);
  if (star) {
    const v = star[2].trim().replace(/^"|"$/g, '');
    try { return /^utf-?8$/i.test(star[1]) ? decodeURIComponent(v) : unescape(v); } catch { /* 坏编码就退到 filename */ }
  }
  const q = /filename\s*=\s*"((?:[^"\\]|\\.)*)"/i.exec(cd);
  if (q) return q[1].replace(/\\(.)/g, '$1');
  const t = /filename\s*=\s*([^;]+)/i.exec(cd);
  return t ? t[1].trim() : '';
}
// Workers 里用自建 ReadableStream 当响应体会丢掉 Content-Length（变成 chunked，前端没有百分比）。
// 上游给了长度就经 FixedLengthStream 转接保留长度；本地/测试环境没有 FixedLengthStream 时原样返回。
// 上游带 Content-Encoding（gzip/br 等）时 fetch 拿到的是解压后的字节，长度对不上，不套。
export function withKnownLength(stream, contentLength, contentEncoding) {
  const len = Number(contentLength);
  if (contentEncoding && !/^\s*identity\s*$/i.test(contentEncoding)) return stream;
  if (typeof FixedLengthStream !== 'function' || !Number.isSafeInteger(len) || len <= 0) return stream;
  const { readable, writable } = new FixedLengthStream(len);
  stream.pipeTo(writable).catch(() => { /* 客户端中断或上游断流，readable 端会报错 */ });
  return readable;
}
// 先读够 limit 字节用于判断，再把读过的块和剩下的流原样接起来下发，不用整份缓存。
async function peekStream(body, limit) {
  const reader = body.getReader();
  const chunks = [];
  let got = 0, done = false;
  try {
    while (got < limit) {
      const r = await reader.read();
      if (r.done) { done = true; break; }
      chunks.push(r.value);
      got += r.value.byteLength;
    }
  } catch (e) {
    try { await reader.cancel(e); } catch {}
    try { reader.releaseLock(); } catch {}
    throw e;
  }
  const head = new Uint8Array(got);
  let o = 0;
  for (const c of chunks) { head.set(c, o); o += c.byteLength; }
  const stream = new ReadableStream({
    start(ctrl) { for (const c of chunks) ctrl.enqueue(c); if (done) ctrl.close(); },
    async pull(ctrl) {
      const r = await reader.read();
      if (r.done) ctrl.close(); else ctrl.enqueue(r.value);
    },
    cancel(reason) { return reader.cancel(reason); },
  });
  return { head, stream };
}
function mergeBase(env) {
  return (env.YT_MERGE_BASE || MERGE_BASE_DEFAULT).replace(/\/$/, '');
}
function mergeToken(env) {
  return (env.YT_MERGE_TOKEN || '').trim();
}
// Cloudflare 530 + error code 1016 = 源站域名解析失败（sslip.io 那台 EC2 不在线或 YT_MERGE_BASE 写错）。
// 521/522/523 同样是源站连不上。不要把英文错误页原样丢给前端。
export function mergeOriginDown(status, text) {
  const body = String(text || '');
  if (status === 530 || status === 521 || status === 522 || status === 523) return true;
  return /error\s*code:\s*1016|Error 1016|Origin DNS error/i.test(body);
}
export function mergeOriginDownMessage(status, text) {
  const hit1016 = /1016/.test(String(text || '')) || status === 530;
  const code = hit1016 ? '530/1016' : String(status || '');
  return '合并服务器连不上（Cloudflare ' + code + '，源站不可达）。请检查 Pages 环境变量 YT_MERGE_BASE（EC2 合并服务地址）和 YT_MERGE_TOKEN（须与 EC2 口令一致），并确认 EC2 上的合并服务进程正在运行。默认 sslip.io 源站不可达时，把 YT_MERGE_BASE 改成你自己的服务地址后重新部署。';
}
function mergeConnectError(e) {
  const detail = (e && e.message) ? String(e.message).replace(/[\r\n]/g, ' ').slice(0, 160) : '网络错误';
  return json({
    ok: false,
    code: 'MERGE_ORIGIN_DOWN',
    error: '合并服务暂时连不上（' + detail + '）。请检查 Pages 环境变量 YT_MERGE_BASE、YT_MERGE_TOKEN，以及 EC2 上的合并服务是否在运行。',
  }, 502);
}
// EC2 排队已满时回 503，正文是 queue_full_payload()：error 以 "queue full:" 开头，
// 并带 running/queued/max_*。只在确认是排队已满时才改成中文 JSON（code: QUEUE_FULL），
// 其它 503 原样透传，让前端走「合并服务器连不上」那条提示。
export function rewriteQueueFull(status, parsed) {
  if (status !== 503 || !parsed || typeof parsed !== 'object') return null;
  const looksFull = parsed.code === 'QUEUE_FULL' || /queue\s*full/i.test(String(parsed.error || ''));
  if (!looksFull) return null;
  const running = statusNum(parsed.running);
  const queued = statusNum(parsed.queued);
  const maxC = statusNum(parsed.max_concurrent);
  const maxQ = statusNum(parsed.max_queue);
  const parts = [];
  if (running !== null && maxC !== null) parts.push('处理中 ' + Math.floor(running) + '/' + Math.floor(maxC));
  else if (running !== null) parts.push('处理中 ' + Math.floor(running));
  if (queued !== null && maxQ !== null) parts.push('排队 ' + Math.floor(queued) + '/' + Math.floor(maxQ));
  else if (queued !== null) parts.push('排队 ' + Math.floor(queued));
  const body = {
    ok: false,
    code: 'QUEUE_FULL',
    error: '当前排队已满' + (parts.length ? '（' + parts.join('，') + '）' : '') + '，请稍后再试。',
  };
  if (running !== null) body.running = Math.floor(running);
  if (queued !== null) body.queued = Math.floor(queued);
  if (maxC !== null) body.max_concurrent = Math.floor(maxC);
  if (maxQ !== null) body.max_queue = Math.floor(maxQ);
  return json(body, 503);
}
async function mergePassthrough(resp) {
  const capped = await readBodyCapped(resp, 16 * 1024);
  if (capped.over) return json({ok:false,error:'合并服务响应过大'},502);
  const text = capped.text;
  if (mergeOriginDown(resp.status, text)) {
    return json({ ok: false, code: 'MERGE_ORIGIN_DOWN', error: mergeOriginDownMessage(resp.status, text) }, 502);
  }
  // EC2 正常时返回 JSON；若上游返回非 JSON（如 Cloudflare 1003），
  // 不能原样透传（前端 r.json() 会抛晦涩的英文错），要转成中文 JSON 错误。
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    if (resp.status >= 500) {
      return json({
        ok: false,
        code: 'MERGE_ORIGIN_DOWN',
        error: '合并服务器连不上或内部出错（HTTP ' + resp.status + '）。请确认 EC2 上的合并服务进程正在运行（Pages 环境变量 YT_MERGE_BASE）。',
      }, 502);
    }
    return json({ ok: false, error: '合并服务返回异常（HTTP ' + resp.status + '）：' + text.slice(0, 200) }, resp.status >= 400 ? resp.status : 502);
  }
  const queueFull = rewriteQueueFull(resp.status, parsed);
  if (queueFull) return queueFull;
  return new Response(text, {
    status: resp.status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}
export const MERGE_LIMIT_HOUR = 5;
export const MERGE_LIMIT_DAY = 15;
export const MERGE_LOCK_SECS = 60; // D1 原子提交冷却
function mergeLimitJson(error) { return json({ok:false,code:'MERGE_RATE_LIMIT',error},429); }
// One conditional INSERT checks the daily/hourly limits and the 60s cooldown
// atomically. A row is a reservation, so rejected jobs can refund exactly their
// own row without racing another request's counters. No KV/isolate fallback.
export async function mergeRateReserve(request, env) {
  const db=env && env.PARSE_DB, ip=clientIpKey(request), none=async()=>{};
  const busy=()=>({deny:json({ok:false,code:'MERGE_UNAVAILABLE',error:RL_BUSY.msg},503),settle:none});
  if (!ip || !db || typeof db.prepare!=='function') return busy();
  const now=Date.now(), prefix='ymr:'+ip+':', end=prefix+'\uffff';
  const dayStart=Math.floor((now+8*3600000)/86400000)*86400000-8*3600000;
  const hourStart=Math.floor(now/3600000)*3600000;
  const key=prefix+crypto.randomUUID();
  try {
    const row=await rlWithTimeout(db.prepare(
      'INSERT INTO rate_counter(k,n,last,exp) SELECT ?,1,?,? WHERE '+
      '(SELECT COUNT(*) FROM rate_counter WHERE k>=? AND k<? AND last>=?)<? AND '+
      '(SELECT COUNT(*) FROM rate_counter WHERE k>=? AND k<? AND last>=?)<? AND '+
      'NOT EXISTS(SELECT 1 FROM rate_counter WHERE k>=? AND k<? AND last>?) RETURNING n'
    ).bind(key,now,now+2*86400000,prefix,end,dayStart,MERGE_LIMIT_DAY,prefix,end,hourStart,MERGE_LIMIT_HOUR,prefix,end,now-MERGE_LOCK_SECS*1000).first(),RL_TIMEOUT_MS);
    if (!row) return {deny:mergeLimitJson('服务器合并次数已达上限或任务刚提交，请稍后再试（每小时5次、每天15次，间隔60秒）'),settle:none};
    let settled=false;
    return {deny:null,settle:async(accepted)=>{
      if(settled)return; settled=true;
      if(accepted)return;
      try{await rlWithTimeout(db.prepare('DELETE FROM rate_counter WHERE k=?').bind(key).run(),RL_TIMEOUT_MS);}
      catch{console.warn('[merge] reservation refund failed; quota retained');}
    }};
  }catch{return busy();}
}
async function handleYt1080Start(request, env) {
  const token = mergeToken(env);
  if (!token)
    return json({ ok: false, error: '未配置合并服务口令：请在 Pages 环境变量里设置 YT_MERGE_TOKEN（与 EC2 合并服务的口令一致），设置后重新部署生效' }, 500);
  const reqUrl = new URL(request.url);
  const ytUrl = reqUrl.searchParams.get('url') || '';
  if (!ytUrl.trim()) return json({ ok: false, error: '请先粘贴 YouTube 分享链接' }, 400);
  // 只把规范化后的单个 YouTube 视频地址交给 EC2 的 yt-dlp：
  // 以前原样转发，任何网址（内网地址、其他站点、整个播放列表）都会被 EC2 去抓取 / 下载。
  const ytLink = extractYoutubeUrl(ytUrl) || '';
  const ytVid = ytLink && isYouTubeUrl(ytLink) ? extractVideoId(ytLink) : null;
  if (!ytVid) return json({ ok: false, error: '只支持单个 YouTube 视频链接（youtube.com / youtu.be）' }, 400);
  const safeYtUrl = 'https://www.youtube.com/watch?v=' + ytVid;
  // 合并任务很吃 EC2：同一 IP（IPv6 按 /64）每小时最多 MERGE_LIMIT_HOUR 次、每天（北京时间）最多 MERGE_LIMIT_DAY 次
  const mergeRate = await mergeRateReserve(request, env);
  if (mergeRate.deny) return mergeRate.deny;
  const qualityRaw = parseInt(reqUrl.searchParams.get('quality') || '1080', 10);
  const quality = [360, 720, 1080].includes(qualityRaw) ? qualityRaw : 1080;
  const modeRaw = reqUrl.searchParams.get('mode') || 'merged';
  const mode = modeRaw === 'silent' ? 'silent' : 'merged';
  try {
    const resp = await fetch(mergeBase(env) + '/yt1080-jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Merge-Token': token, 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1', 'Accept': 'application/json' },
      body: JSON.stringify({
        url: safeYtUrl,
        quality: quality,
        mode: mode,
        format: mergeFormat(quality, mode),
        format_sort: 'vcodec:h264,acodec:aac,res:' + quality + ',ext:mp4:m4a',
        merge_output_format: 'mp4',
      }),
    });
    await mergeRate.settle(resp.ok); // 只有 EC2 真正接下任务才保留占位（拒绝 / 排队满 / 5xx 退还）
    return mergePassthrough(resp);
  } catch (e) {
    // A lost response does not prove the upstream rejected the job. Retain quota
    // and cooldown on network failures to prevent ambiguous retries duplicating work.
    await mergeRate.settle(true); // 结果不明：保留占位
    return mergeConnectError(e);
  }
}
// Resource budgets share the existing D1 authority; never fall back to KV or
// isolate memory. Partial charges are deliberately retained after failures.
export const MERGE_READ_POLICY = Object.freeze({
  statusPerMinute: 120, statusGlobalMinute: 600,
  filePerMinute: 120, fileGlobalMinute: 600, filePerJobDay: 512,
  filePerDay: 4096, fileGlobalDay: 20000,
  streamsPerIp: 6, streamsGlobal: 12, streamMs: 10 * 60 * 1000,
  maxFileBytes: 1024 ** 3, bytesPerIpDay: 8 * 1024 ** 3, bytesGlobalDay: 80 * 1024 ** 3,
});
class ResourceError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function resourceResponse(e) {
  return json({ok:false,code:e.status === 429 ? 'RESOURCE_RATE_LIMIT' : e.status === 413 ? 'RESOURCE_TOO_LARGE' : 'RESOURCE_UNAVAILABLE',error:e.message || RL_BUSY.msg}, e.status || 503);
}
function resourceDb(env) {
  if (!env?.PARSE_DB || typeof env.PARSE_DB.prepare !== 'function') throw new ResourceError(503, RL_BUSY.msg);
  return env.PARSE_DB;
}
export async function resourceSpend(env, key, amount, limit, exp) {
  const db = resourceDb(env);
  if (!Number.isSafeInteger(amount) || amount < 0 || amount > limit) throw new ResourceError(413, '请求数据量过大，请分段下载或缩小附件');
  let got;
  try {
    got = await rlWithTimeout(db.prepare(
      'INSERT INTO rate_counter(k,n,last,exp) VALUES(?,?,?,?) ON CONFLICT(k) DO UPDATE SET n=n+excluded.n,last=excluded.last WHERE rate_counter.n+excluded.n<=? RETURNING n'
    ).bind(key,amount,Date.now(),exp,limit).first(),RL_TIMEOUT_MS);
  } catch { throw new ResourceError(503, RL_BUSY.msg); }
  if (!got) throw new ResourceError(429, '请求或流量额度已达上限，请稍后再试');
}
async function resourceRate(request, env, kind, id = '') {
  const ip = clientIpKey(request);
  if (!ip) throw new ResourceError(503, RL_BUSY.msg);
  const minute = Math.floor(Date.now()/60000), day = rlDate(), exp = Date.now()+2*86400000;
  const limits = kind === 'status' ? [MERGE_READ_POLICY.statusPerMinute,MERGE_READ_POLICY.statusGlobalMinute] : kind === 'feedback' ? [6,60] : [MERGE_READ_POLICY.filePerMinute,MERGE_READ_POLICY.fileGlobalMinute];
  await resourceSpend(env,`res:${kind}:m:${minute}:ip:${ip}`,1,limits[0],exp);
  await resourceSpend(env,`res:${kind}:m:${minute}:all`,1,limits[1],exp);
  if (kind === 'file') {
    await resourceSpend(env,`res:file:d:${day}:job:${id}`,1,MERGE_READ_POLICY.filePerJobDay,exp);
    await resourceSpend(env,`res:file:d:${day}:ip:${ip}`,1,MERGE_READ_POLICY.filePerDay,exp);
    await resourceSpend(env,`res:file:d:${day}:all`,1,MERGE_READ_POLICY.fileGlobalDay,exp);
  }
}
// Leases cover the fetch, prefix probe and entire response, not just headers.
// Cancellation is requested before a slot is released; a hard deadline bounds
// clients that stop reading. Ownership prevents old cleanup deleting a new lease.
export async function resourceLease(request, env, kind, perIp, globalMax, durationMs) {
  const db=resourceDb(env), ip=clientIpKey(request);
  if (!ip) throw new ResourceError(503, RL_BUSY.msg);
  const now=Date.now(), expiry=now+durationMs+5000, owner=(()=>{const a=crypto.getRandomValues(new Uint32Array(2));return a[0]*65536+(a[1]&65535);})();
  const keys=[];
  const release=async()=>{
    for(const key of keys.splice(0)) {
      try { await rlWithTimeout(db.prepare('DELETE FROM rate_counter WHERE k=? AND n=?').bind(key,owner).run(),RL_TIMEOUT_MS); }
      catch { /* Retain bounded lease on cleanup failure. */ }
    }
  };
  try {
    for(const [scope,max] of [[`ip:${ip}`,perIp],['all',globalMax]]) {
      let found=false;
      for(let i=0;i<max;i++) {
        const key=`res:lease:${kind}:${scope}:${i}`;
        const row=await rlWithTimeout(db.prepare(
          'INSERT INTO rate_counter(k,n,last,exp) VALUES(?,?,?,?) ON CONFLICT(k) DO UPDATE SET n=excluded.n,last=excluded.last,exp=excluded.exp WHERE rate_counter.exp<=? RETURNING n'
        ).bind(key,owner,now,expiry,now).first(),RL_TIMEOUT_MS);
        if(row) { keys.push(key); found=true; break; }
      }
      if(!found) throw new ResourceError(429,'同时处理的请求过多，请稍后重试');
    }
    return {release};
  } catch(e) { await release(); throw e instanceof ResourceError ? e : new ResourceError(503,RL_BUSY.msg); }
}
function resourceDeadline(request, ms) {
  const ctrl=new AbortController();
  const onAbort=()=>ctrl.abort(request.signal.reason);
  request.signal.addEventListener('abort',onAbort,{once:true});
  if(request.signal.aborted)onAbort();
  const timer=setTimeout(()=>ctrl.abort(new Error('请求超时，请重试或继续下载')),ms);
  return {signal:ctrl.signal,abort:()=>ctrl.abort(),close:()=>{clearTimeout(timer);request.signal.removeEventListener('abort',onAbort);}};
}
async function holdResourceResponse(resp, lease, deadline) {
  if(!resp.body) { deadline.close(); await lease.release(); return resp; }
  const reader=resp.body.getReader();let done=false,controller;
  const finish=async()=>{if(done)return;done=true;deadline.signal.removeEventListener('abort',abort);deadline.close();await lease.release();};
  const abort=()=>{
    try { controller?.error(new Error('下载中断，请继续下载')); } catch {}
    void reader.cancel('resource deadline').catch(()=>{}).then(finish);
  };
  const body=new ReadableStream({
    start(c){controller=c;deadline.signal.addEventListener('abort',abort,{once:true});if(deadline.signal.aborted)abort();},
    async pull(c){try{const r=await reader.read();if(done)return;if(r.done){await finish();c.close();}else c.enqueue(r.value);}catch(e){await finish();try{c.error(e);}catch{}}},
    async cancel(reason){try{await reader.cancel(reason);}finally{await finish();}}
  },{highWaterMark:0});
  return new Response(body,resp);
}
async function mergeReadBytes(request,env,amount) {
  const day=rlDate(),ip=clientIpKey(request),exp=Date.now()+2*86400000;
  await resourceSpend(env,`res:file:bytes:${day}:ip:${ip}`,amount,MERGE_READ_POLICY.bytesPerIpDay,exp);
  await resourceSpend(env,`res:file:bytes:${day}:all`,amount,MERGE_READ_POLICY.bytesGlobalDay,exp);
}
// Reserve declared bytes BEFORE any body read, including the extra prefix.
// Missing length reserves the full bounded stream allowance. No refund on cancel:
// this is an admission budget, not a billing counter attackers can race/refund.
async function mergeFileFetch(request,env,url,init) {
  const resp=await fetch(url,init);
  if(!resp.ok || !resp.body || /json|html/i.test(resp.headers.get('Content-Type')||'')) return resp;
  try {
    // fetch exposes decoded bytes for encoded bodies: compressed length is not a byte budget.
    const encoded=resp.headers.get('Content-Encoding') && resp.headers.get('Content-Encoding')!=='identity';
    const len=encoded?null:resp.headers.get('Content-Length');
    const amount=len===null?MERGE_READ_POLICY.maxFileBytes:Number(len);
    if(!Number.isSafeInteger(amount)||amount<0||amount>MERGE_READ_POLICY.maxFileBytes)throw new ResourceError(413,'成品过大，请使用不超过1GiB的分段下载');
    await mergeReadBytes(request,env,amount);
    const reader=resp.body.getReader();let read=0;
    return new Response(new ReadableStream({
      async pull(c){try{const r=await reader.read();if(r.done){c.close();return;}read+=r.value.byteLength;if(read>amount){void reader.cancel('byte budget');c.error(new Error('成品长度超出预算'));return;}c.enqueue(r.value);}catch(e){c.error(e);}},
      cancel(reason){return reader.cancel(reason);}
    },{highWaterMark:0}),resp);
  } catch(e) { try{await resp.body.cancel();}catch{} throw e; }
}
const mergeProofPending=new Map();
async function mergeProofKey(env,id,resp,total) {
  const etag=resp.headers.get('ETag')||'',modified=resp.headers.get('Last-Modified')||'';
  // Cache only versioned responses; absent/weak-only validators must be probed.
  if(!(etag && !/^W\//i.test(etag)) && !modified)return '';
  const identity=JSON.stringify([mergeBase(env),id,etag,modified,total]);
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(identity))),b=>b.toString(16).padStart(2,'0')).join('');
  return 'res:proof:'+hash;
}
async function readMergeProof(env,key) {
  if(!key)return null;
  try {
    const row=await rlWithTimeout(resourceDb(env).prepare('SELECT n,exp FROM rate_counter WHERE k=?').bind(key).first(),RL_TIMEOUT_MS);
    if(row && row.exp>Date.now() && [1,2].includes(row.n))return row.n===2?{kind:'mp4'}:{kind:'unknown'};
  } catch { throw new ResourceError(503,RL_BUSY.msg); }
  return null;
}
async function saveMergeProof(env,key,sn) {
  if(!key || sn.ok===false)return;
  try { await rlWithTimeout(resourceDb(env).prepare('INSERT INTO rate_counter(k,n,last,exp) VALUES(?,?,?,?) ON CONFLICT(k) DO UPDATE SET n=excluded.n,last=excluded.last,exp=excluded.exp').bind(key,sn.kind==='mp4'?2:1,Date.now(),Date.now()+300000).run(),RL_TIMEOUT_MS); }
  catch { throw new ResourceError(503,RL_BUSY.msg); }
}
function parseMergeRange(value) {
  const m=/^bytes (\d+)-(\d+)\/(\d+)$/.exec(value||'');
  if(!m)throw new Error('成品文件头范围不一致');
  const [start,end,total]=m.slice(1).map(Number);
  if(![start,end,total].every(Number.isSafeInteger)||start>end||end>=total)throw new Error('成品文件头范围不一致');
  return {start,end,total};
}
async function mergePrefixProof(request,env,id,resp,total,fileUrl,baseHeaders) {
  const key=await mergeProofKey(env,id,resp,total), cached=await readMergeProof(env,key);
  if(cached)return cached;
  if(key && mergeProofPending.has(key))return mergeProofPending.get(key);
  const work=(async()=>{
    const prefix=await mergeFileFetch(request,env,fileUrl,{headers:{...baseHeaders,Range:'bytes=0-524287'},signal:request.signal});
    let probe;
    try {
      if(!prefix.ok||!prefix.body||/json|html/i.test(prefix.headers.get('Content-Type')||''))throw new Error('成品校验失败');
      const part=prefix.status===206?parseMergeRange(prefix.headers.get('Content-Range')):null,needed=Math.min(524288,total);
      if(prefix.status!==200&&prefix.status!==206)throw new Error('成品校验失败');
      if(part&&(part.start!==0||part.end+1<needed))throw new Error('成品文件头不完整');
      for(const k of ['ETag','Last-Modified']){const v=resp.headers.get(k);if(v&&prefix.headers.get(k)!==v)throw new Error('成品文件已变化');}
      const prefixTotal=part?part.total:Number(prefix.headers.get('Content-Length'));
      if(prefixTotal&&prefixTotal!==total)throw new Error('成品文件长度已变化');
      probe=await peekStream(prefix.body,524288);
      if(probe.head.length<needed)throw new Error('成品文件头不完整');
      const sn=sniffMergedHead(probe.head);await saveMergeProof(env,key,sn);return sn;
    } finally {try{await (probe?probe.stream:prefix.body)?.cancel();}catch{}}
  })();
  // Global stream leases bound this map as well. No unbounded id cache.
  if(key)mergeProofPending.set(key,work);
  try{return await work;}finally{if(key)mergeProofPending.delete(key);}
}
const mergeStatusCache=new Map(),mergeStatusPending=new Map();
export function _resetMergeReadCaches(){mergeStatusCache.clear();mergeStatusPending.clear();mergeProofPending.clear();}
async function handleYt1080Status(request,env) {
  const id=new URL(request.url).searchParams.get('id')||'',bad=badJobId(id);if(bad)return bad;
  if(request.method!=='GET')return json({ok:false,error:'方法不支持'},405);
  if(!mergeToken(env))return json({ok:false,error:'未配置合并服务口令'},500);
  try {
    await resourceRate(request,env,'status');
    const key=JSON.stringify([mergeBase(env),id]),cached=mergeStatusCache.get(key);
    if(cached&&cached.exp>Date.now())return new Response(cached.text,{status:cached.status,headers:cached.headers});
    if(mergeStatusPending.has(key))return (await mergeStatusPending.get(key)).clone();
    const work=(async()=>{
      let lease,deadline;
      try {
        lease=await resourceLease(request,env,'merge-status',4,12,5000);
        deadline=resourceDeadline(request,5000);
        const r=await handleYt1080StatusUnchecked(new Request(request,{signal:deadline.signal}),env);
        const text=await r.text(),headers=Object.fromEntries(r.headers);
        if(r.status===200||r.status===404){if(mergeStatusCache.size>=128)mergeStatusCache.delete(mergeStatusCache.keys().next().value);mergeStatusCache.set(key,{text,headers,status:r.status,exp:Date.now()+2000});}
        return new Response(text,{status:r.status,headers});
      } finally {deadline?.close();if(lease)await lease.release();}
    })();
    // Publish the flight before admission's first await can let peers race it.
    mergeStatusPending.set(key,work);
    try{return (await work).clone();}finally{mergeStatusPending.delete(key);}
  } catch(e){return resourceResponse(e);}
}
async function handleYt1080File(request,env) {
  const id=new URL(request.url).searchParams.get('id')||'',bad=badJobId(id);if(bad)return bad;
  if(request.method!=='GET')return json({ok:false,error:'方法不支持'},405);
  // Reject malformed ranges before spending quotas or allocating any lease.
  const range=request.headers.get('Range');
  if(range){const m=/^bytes=(\d+)-(\d*)$/.exec(range);if(!m||!Number.isSafeInteger(+m[1])||(m[2]&&(!Number.isSafeInteger(+m[2])||+m[2]<+m[1])))return json({ok:false,error:'下载范围无效'},400);}
  if(!mergeToken(env))return json({ok:false,error:'未配置合并服务口令'},500);
  let lease,deadline,held=false;
  try{
    await resourceRate(request,env,'file',id);
    lease=await resourceLease(request,env,'merge-file',MERGE_READ_POLICY.streamsPerIp,MERGE_READ_POLICY.streamsGlobal,MERGE_READ_POLICY.streamMs);
    deadline=resourceDeadline(request,MERGE_READ_POLICY.streamMs);
    const resp=await handleYt1080FileUnchecked(new Request(request,{signal:deadline.signal}),env);
    if(!resp.ok)return resp;
    const result=await holdResourceResponse(resp,lease,deadline);held=true;return result;
  }catch(e){return resourceResponse(e);}finally{if(!held){deadline?.close();if(lease)await lease.release();}}
}

// 合并任务 id 只允许 6–64 位字母数字 _ -：挡掉 '.'、'..'、%2e、斜杠等，非法 id 不转发给 EC2
export const MERGE_JOB_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
function badJobId(id) {
  if (!id) return json({ ok: false, code: 'BAD_JOB_ID', error: '缺少任务编号' }, 400);
  if (!MERGE_JOB_ID_RE.test(id)) return json({ ok: false, code: 'BAD_JOB_ID', error: '任务编号无效' }, 400);
  return null;
}
async function handleYt1080StatusUnchecked(request, env) {
  const id = new URL(request.url).searchParams.get('id') || '';
  const bad = badJobId(id);
  if (bad) return bad;
  const token = mergeToken(env);
  if (!token) return json({ ok: false, error: '未配置合并服务口令' }, 500);
  try {
    const resp = await fetch(mergeBase(env) + '/yt1080-jobs/' + encodeURIComponent(id), {
      signal: request.signal,
      headers: { 'X-Merge-Token': token, 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1', 'Accept': 'application/json' },
    });
    if (resp.ok) {
      const body = await readBodyCapped(resp, 16 * 1024);
      if(body.over)return json({ok:false,error:'合并服务响应过大'},502);
      const text = body.text;
      let s = null;
      try { s = JSON.parse(text); } catch { /* 交给 mergePassthrough 处理非 JSON */ }
      if (s && s.status === 'done') {
        const v = mergeCodecVerdict(s);
        if (v && !v.ok) return json(notIphone(v.fmt));
      }
      return mergePassthrough(new Response(text, { status: resp.status, headers: resp.headers }));
    }
    return mergePassthrough(resp);
  } catch (e) {
    return mergeConnectError(e);
  }
}
async function handleYt1080FileUnchecked(request, env) {
  const id = new URL(request.url).searchParams.get('id') || '';
  const bad = badJobId(id);
  if (bad) return bad;
  const range = request.headers.get('Range');
  if (range && !/^bytes=\d+-\d*$/.test(range)) return json({ok:false,error:'下载范围无效'},400);
  const offset = range ? Number(range.match(/^bytes=(\d+)-/)[1]) : 0;
  const end = range ? range.split('-')[1] : '';
  if (!Number.isSafeInteger(offset) || (end && (!Number.isSafeInteger(Number(end)) || Number(end)<offset))) return json({ok:false,error:'下载范围无效'},400);
  const token = mergeToken(env);
  if (!token) return json({ ok: false, error: '未配置合并服务口令' }, 500);
  try {
    const fileUrl = mergeBase(env) + '/yt1080-jobs/' + encodeURIComponent(id) + '/file';
    const baseHeaders = { 'X-Merge-Token': token, 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1', 'Accept': 'application/json' };
    const upHeaders = {...baseHeaders};
    if (range) upHeaders.Range = range;
    const ifRange = request.headers.get('If-Range');
    if (ifRange && ifRange.length <= 512) upHeaders['If-Range'] = ifRange;
    const resp = await mergeFileFetch(request, env, fileUrl, {headers:upHeaders,signal:request.signal});
    if (!resp.ok) return mergePassthrough(resp);
    const upType = resp.headers.get('content-type') || '';
    // 上游 200 却是 JSON/HTML（错误页）：原样下发，前端 __hkSave 靠 blob.type 识别成错误。
    if (/json|html/i.test(upType) || !resp.body) return mergePassthrough(resp);
    // 不靠后缀名：看文件开头。webm 或 AV1/Opus 的 MP4 → 中文错误；avc1 或判断不了 → 放行。
    const probeLimit = 512 * 1024;
    let head, stream = resp.body, sn;
    try {
      if (resp.status === 206) {
        const part = parseMergeRange(resp.headers.get('Content-Range'));
        if (part.start !== offset) throw new Error('成品下载范围不一致');
        const needed = Math.min(probeLimit, part.total);
        if (part.start === 0) ({head,stream} = await peekStream(resp.body,probeLimit));
        if (part.start > 0 || head.length < needed) {
          sn = await mergePrefixProof(request,env,id,resp,part.total,fileUrl,baseHeaders);
        } else {
          sn = sniffMergedHead(head);
          await saveMergeProof(env,await mergeProofKey(env,id,resp,part.total),sn);
        }
      } else {
        ({head,stream} = await peekStream(resp.body,probeLimit));
        sn = sniffMergedHead(head);
        const total=Number(resp.headers.get('Content-Length'));
        if(Number.isSafeInteger(total)&&total>0)await saveMergeProof(env,await mergeProofKey(env,id,resp,total),sn);
      }
    } catch (e) { try{await stream.cancel();}catch{} throw e; }
    if (sn.ok === false) {
      try { await stream.cancel(); } catch { /* ignore */ }
      return json(notIphone(sn.fmt), 415);
    }
    const headers = new Headers(resp.headers);
    let fname = dispositionFilename(resp.headers.get('content-disposition') || '');
    fname = fname.replace(/["\r\n\\/]/g, '').slice(0, 80);
    // 只在没有上游文件名时补一个；确认是 MP4 才补 .mp4，不把别的容器改名成 .mp4。
    if (!fname) fname = 'youtube_' + id.replace(/[^\w-]/g, '').slice(0, 24) + (sn.kind === 'mp4' ? '.mp4' : '');
    const ascii = fname.replace(/[^\x20-\x7e]/g, '_');
    if (sn.kind === 'mp4') headers.set('Content-Type', 'video/mp4');
    else if (!upType) headers.set('Content-Type', 'application/octet-stream');
    headers.set('Content-Disposition', 'attachment; filename="' + ascii + '"; filename*=UTF-8\'\'' + rfc5987(fname));
    headers.set('Access-Control-Expose-Headers', 'Content-Length, Content-Disposition, Content-Range, ETag, Last-Modified');
    headers.set('Cache-Control', 'no-store');
    return new Response(withKnownLength(stream, resp.headers.get('content-length'), resp.headers.get('content-encoding')), { status: resp.status === 206 ? 206 : 200, headers });
  } catch (e) {
    return e instanceof ResourceError ? resourceResponse(e) : mergeConnectError(e);
  }
}

/* ================= 服务器状态 /api/server-status、/api/ping ================= */
// 前端「服务器状态」卡片用。Worker 带 X-Merge-Token 请求 EC2 的 GET /status（契约见文件顶部注释），
// 只回传清洗过的数字，绝不回传口令或上游原文。结果在边缘缓存 SERVER_STATUS_TTL 秒，避免频繁打 EC2。
// 这两个接口只给本站页面用，不加 Access-Control-Allow-Origin。
export const SERVER_STATUS_TIMEOUT_MS = 5000;
export const SERVER_STATUS_MAX_BODY = 16 * 1024;
const SERVER_STATUS_TTL = 4;
// mergeBase -> { done, at, promise }：同一 isolate 内单飞 + 4 秒兜底缓存（pages.dev 上 Cache API 不生效），
// 并发请求共用同一个进行中的 EC2 请求。
const serverStatusMemo = new Map();

function statusNum(v) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
}
function statusPct(used, total, given) {
  let p = null;
  if (used !== null && total !== null && total > 0) p = (used / total) * 100;
  else if (given !== null) p = given;
  if (p === null) return null;
  return Math.round(Math.min(100, Math.max(0, p)) * 10) / 10;
}
function statusObj(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}
// 把 EC2 /status 的 JSON 清洗成只含数字的固定结构（多余字段一律丢弃）
export function sanitizeServerStatus(raw) {
  const r = statusObj(raw);
  const m = statusObj(r.mem), c = statusObj(r.cpu), d = statusObj(r.disk), j = statusObj(r.jobs);
  const memTotal = statusNum(m.total), memUsed = statusNum(m.used);
  const diskTotal = statusNum(d.total), diskUsed = statusNum(d.used);
  const load1 = statusNum(c.load1), load5 = statusNum(c.load5), load15 = statusNum(c.load15);
  const coresRaw = statusNum(c.cores);
  const cores = coresRaw !== null && coresRaw >= 1 ? Math.floor(coresRaw) : null;
  const cpuPct = load1 !== null && cores ? statusPct(load1, cores, null) : statusPct(null, null, statusNum(c.percent));
  let running = statusNum(j.running), queued = statusNum(j.queued);
  if (running === null) running = statusNum(r.running);
  if (queued === null) queued = statusNum(r.queued);
  const uptime = statusNum(r.uptimeSec);
  return {
    mem: { total: memTotal, used: memUsed, percent: statusPct(memUsed, memTotal, statusNum(m.percent)) },
    cpu: { load1, load5, load15, cores, percent: cpuPct },
    disk: { total: diskTotal, used: diskUsed, percent: statusPct(diskUsed, diskTotal, statusNum(d.percent)) },
    uptimeSec: uptime === null ? null : Math.floor(uptime),
    jobs: { running: running === null ? null : Math.floor(running), queued: queued === null ? null : Math.floor(queued) },
  };
}

// 最多读 limit 字节；超过就停止读取并返回 { text: 已读部分, over: true }
async function readBodyCapped(resp, limit) {
  if (!resp.body || typeof resp.body.getReader !== 'function') {
    const t = await resp.text();
    return new TextEncoder().encode(t).length > limit ? { text: t.slice(0, limit), over: true } : { text: t, over: false };
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      try { await reader.cancel(); } catch {}
      chunks.push(value.subarray(0, Math.max(0, value.byteLength - (size - limit))));
      return { text: new TextDecoder().decode(concatBytes(chunks)), over: true };
    }
    chunks.push(value);
  }
  return { text: new TextDecoder().decode(concatBytes(chunks)), over: false };
}
function concatBytes(chunks) {
  let n = 0;
  for (const c of chunks) n += c.byteLength;
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.byteLength; }
  return out;
}

// /status 专用的「源站不可达」判断（比 mergeOriginDown 更宽，只用于状态卡片）：
//   502 / 504 / 520–530 —— 网关或 Cloudflare 连不上源站；
//   任何带 `server: cloudflare` 的 5xx —— 是 Cloudflare 边缘替源站回的错误页；
//   以及原有的 530·1016 / Origin DNS error 页面。
// 其余 5xx（500、501、503、505–519、531–599）说明 EC2 进程自己在回话，算在线但异常。
export function statusOriginUnreachable(status, headers, text) {
  if (mergeOriginDown(status, text)) return true;
  if (status === 502 || status === 504 || (status >= 520 && status <= 530)) return true;
  if (status >= 500 && status <= 599) {
    const server = headers && typeof headers.get === 'function' ? String(headers.get('server') || '') : '';
    if (/^\s*cloudflare\b/i.test(server)) return true;
  }
  return false;
}

// 实际探测 EC2。返回给前端的 body（不含口令）。opts.timeoutMs 仅供测试缩短超时。
// online:false  —— 未配置口令 / 超时 / 连不上 / 网关类 5xx（502/504/520–530/Cloudflare 错误页）/ 其它非预期状态 / 格式异常
// online:true   —— 200 正常（statusSupported:true）；404 旧版无 /status（statusSupported:false）；
//                  401/403 口令不匹配（authFailed:true）；非网关类 5xx 或 200 但响应体超 16KB（degraded:true）。后三种不带统计数据。
export async function fetchServerStatus(env, opts) {
  const checkedAt = Date.now();
  const token = mergeToken(env);
  if (!token) return { ok: true, online: false, latencyMs: null, error: '未配置合并服务', checkedAt };
  const timeoutMs = (opts && opts.timeoutMs) || SERVER_STATUS_TIMEOUT_MS;
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
  const offline = (error) => ({ ok: true, online: false, latencyMs: null, error, checkedAt });
  try {
    const t0 = Date.now();
    let resp;
    try {
      resp = await fetch(mergeBase(env) + '/status', {
        method: 'GET',
        headers: { 'X-Merge-Token': token, 'Accept': 'application/json', 'User-Agent': 'yt-site-status/1' },
        signal: ctrl.signal,
      });
    } catch (e) {
      if (timedOut || (e && e.name === 'AbortError')) return offline('连接超时');
      return offline('无法连接服务器');
    }
    const latencyMs = Math.max(0, Date.now() - t0);
    let body;
    try {
      body = await readBodyCapped(resp, SERVER_STATUS_MAX_BODY);
    } catch {
      if (timedOut) return offline('连接超时');
      body = { text: '', over: false };
    }
    const st = resp.status;
    if (statusOriginUnreachable(st, resp.headers, body.text)) return offline('服务器不可达');
    const onlineBut = (extra) => Object.assign({ ok: true, online: true, latencyMs }, extra, { checkedAt });
    if (st === 404) return onlineBut({ statusSupported: false });
    if (st === 401 || st === 403) return onlineBut({ authFailed: true, error: '状态鉴权失败（HTTP ' + st + '）' });
    if (st >= 500 && st <= 599) return onlineBut({ degraded: true, error: '服务器异常（HTTP ' + st + '）' });
    if (st !== 200) return offline('服务器异常（HTTP ' + st + '）');
    // 200 但响应体超过 16KB：服务进程在回话，只是内容不对，算「在线 · 异常」。
    if (body.over) return onlineBut({ degraded: true, error: '服务器返回内容过大' });
    let raw;
    try { raw = JSON.parse(body.text); } catch { return offline('服务器返回格式异常'); }
    if (!raw || typeof raw !== 'object' || raw.ok === false) return offline('服务器返回格式异常');
    return Object.assign({ ok: true, online: true, latencyMs, statusSupported: true }, sanitizeServerStatus(raw), { checkedAt });
  } finally {
    clearTimeout(timer);
  }
}

export function _resetServerStatusCache() {
  serverStatusMemo.clear();
}

// 先查 Cache API，没有再问 EC2 并写回缓存。整个过程只在单飞 Promise 里跑一次。
async function loadServerStatus(request, env, ctx) {
  const cache = typeof caches !== 'undefined' && caches && caches.default ? caches.default : null;
  const cacheKey = new Request(new URL('/api/server-status', request.url).toString(), { method: 'GET' });
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return await hit.json();
    } catch {}
  }
  const body = await fetchServerStatus(env);
  if (cache) {
    try {
      const p = cache.put(cacheKey, new Response(JSON.stringify(body), {
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=' + SERVER_STATUS_TTL },
      }));
      if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(p.catch(() => {})); else await p;
    } catch {}
  }
  return body;
}

async function handleServerStatus(request, env, ctx) {
  const memoKey = mergeBase(env) + '|' + (mergeToken(env) ? '1' : '0');
  let entry = serverStatusMemo.get(memoKey);
  const fresh = entry && (!entry.done || Date.now() - entry.at < SERVER_STATUS_TTL * 1000);
  if (!fresh) {
    // 同步登记，后续并发请求直接复用这个 Promise
    const e = { done: false, at: 0, promise: null };
    e.promise = loadServerStatus(request, env, ctx).then(
      (body) => { e.done = true; e.at = Date.now(); return body; },
      (err) => { if (serverStatusMemo.get(memoKey) === e) serverStatusMemo.delete(memoKey); throw err; },
    );
    serverStatusMemo.set(memoKey, e);
    entry = e;
  }
  let body;
  try {
    body = await entry.promise;
  } catch {
    body = { ok: true, online: false, latencyMs: null, error: '无法连接服务器', checkedAt: Date.now() };
  }
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=' + SERVER_STATUS_TTL },
  });
}

/* ================= 队列徽章 /api/queue ================= */
// 公开转发 EC2 GET /queue，不带口令。字段清洗后只回传四个数字。
export const QUEUE_TIMEOUT_MS = 5000;
export const QUEUE_MAX_BODY = 16 * 1024;
const QUEUE_TTL = 4;
const queueMemo = { key: '', done: false, at: 0, promise: null };

export function sanitizeQueue(raw) {
  const r = statusObj(raw);
  const running = statusNum(r.running);
  const queued = statusNum(r.queued);
  const maxC = statusNum(r.max_concurrent);
  const maxQ = statusNum(r.max_queue);
  if (running === null || queued === null || maxC === null || maxQ === null) return null;
  return {
    ok: true,
    running: Math.floor(running),
    queued: Math.floor(queued),
    max_concurrent: Math.floor(maxC),
    max_queue: Math.floor(maxQ),
  };
}

export function _resetQueueCache() {
  queueMemo.key = '';
  queueMemo.done = false;
  queueMemo.at = 0;
  queueMemo.promise = null;
}

export async function fetchQueue(env, opts) {
  const timeoutMs = (opts && opts.timeoutMs) || QUEUE_TIMEOUT_MS;
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
  const fail = (error) => ({ ok: false, error });
  try {
    let resp;
    try {
      resp = await fetch(mergeBase(env) + '/queue', {
        method: 'GET',
        headers: { 'Accept': 'application/json', 'User-Agent': 'yt-site-queue/1' },
        signal: ctrl.signal,
      });
    } catch (e) {
      if (timedOut || (e && e.name === 'AbortError')) return fail('连接超时');
      return fail('无法连接服务器');
    }
    let body;
    try {
      body = await readBodyCapped(resp, QUEUE_MAX_BODY);
    } catch {
      if (timedOut) return fail('连接超时');
      body = { text: '', over: false };
    }
    const st = resp.status;
    if (statusOriginUnreachable(st, resp.headers, body.text)) return fail('服务器不可达');
    if (st !== 200) return fail('服务器异常（HTTP ' + st + '）');
    if (body.over) return fail('服务器返回内容过大');
    let raw;
    try { raw = JSON.parse(body.text); } catch { return fail('服务器返回格式异常'); }
    const clean = sanitizeQueue(raw);
    if (!clean) return fail('服务器返回格式异常');
    return clean;
  } finally {
    clearTimeout(timer);
  }
}

async function handleQueue(request, env, ctx) {
  const memoKey = mergeBase(env);
  const fresh = queueMemo.key === memoKey && queueMemo.promise && (!queueMemo.done || Date.now() - queueMemo.at < QUEUE_TTL * 1000);
  if (!fresh) {
    queueMemo.key = memoKey;
    queueMemo.done = false;
    queueMemo.at = 0;
    const p = fetchQueue(env).then(
      (body) => { if (queueMemo.promise === p) { queueMemo.done = true; queueMemo.at = Date.now(); } return body; },
      (err) => { if (queueMemo.promise === p) _resetQueueCache(); throw err; },
    );
    queueMemo.promise = p;
  }
  let body;
  try {
    body = await queueMemo.promise;
  } catch {
    body = { ok: false, error: '无法连接服务器' };
  }
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=' + QUEUE_TTL,
    },
  });
}

function handlePing() {
  return new Response(JSON.stringify({ ok: true, t: Date.now() }), {
    status: 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

/* Experimental direct parse (no RedFox): Worker fetches YouTube InnerTube
   player API, returns only format metadata (no stream URLs) for testing. */
async function handleYtDirect(request, env) {
  const reqUrl = new URL(request.url);
  const ytUrl = reqUrl.searchParams.get('url') || '';
  const m = ytUrl.match(/[?&]v=([A-Za-z0-9_-]{6,20})/) || ytUrl.match(/youtu\.be\/([A-Za-z0-9_-]{6,20})/);
  if (!m) return json({ ok: false, error: '请先粘贴 YouTube 分享链接' }, 400);
  const vid = m[1];
  const xrl = await ytExtraTake(request, env, 'direct', vid);
  if (!xrl.ok) {
    const response = json({ ok: false, code: 'RATE_LIMITED', error: xrl.msg }, xrl.status);
    if (xrl.retryAfter) response.headers.set('Retry-After', String(xrl.retryAfter));
    return response;
  }
  const results = [];
  // Method 1: InnerTube WEB client
  try {
    const resp = await fetch('https://www.youtube.com/youtubei/v1/player?key=AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36', 'Accept': 'application/json' },
      body: JSON.stringify({ context: { client: { clientName: 'WEB', clientVersion: '2.20240111.09.00', hl: 'zh-CN' } }, videoId: vid, racyCheckOk: true, contentCheckOk: true }),
    });
    const d = await resp.json().catch(() => ({}));
    const sd = d.streamingData || {};
    const fmts = [...(sd.formats || []), ...(sd.adaptiveFormats || [])];
    results.push({ method: 'innertube-web', http: resp.status, playability: (d.playabilityStatus || {}).status || '', reason: ((d.playabilityStatus || {}).reason || '').slice(0, 120), count: fmts.length, formats: fmts.map(f => ({ itag: f.itag, mime: (f.mimeType || '').split(';')[0], height: f.height || 0, quality: f.qualityLabel || '', hasUrl: !!f.url, hasCipher: !!f.signatureCipher })) });
  } catch (e) {
    results.push({ method: 'innertube-web', error: String(e).slice(0, 200) });
  }
  // Method 2: watch page HTML, extract ytInitialPlayerResponse
  try {
    const resp = await fetch('https://www.youtube.com/watch?v=' + vid, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36', 'Accept-Language': 'zh-CN,zh;q=0.9' },
    });
    const html = await resp.text();
    const mm = html.match(/ytInitialPlayerResponse\s*=\s*(\{.+?\});\s*var meta/) || html.match(/ytInitialPlayerResponse\s*=\s*(\{.+?\});<\/script>/);
    let count = 0, playability = '', fmts = [];
    if (mm) {
      try {
        const d = JSON.parse(mm[1]);
        playability = (d.playabilityStatus || {}).status || '';
        const sd = d.streamingData || {};
        fmts = [...(sd.formats || []), ...(sd.adaptiveFormats || [])];
        count = fmts.length;
      } catch (e) { playability = 'parse-error'; }
    }
    results.push({ method: 'watch-html', http: resp.status, htmlLen: html.length, hasPlayerResponse: !!mm, playability: playability, count: count, formats: fmts.map(f => ({ itag: f.itag, mime: (f.mimeType || '').split(';')[0], height: f.height || 0, quality: f.qualityLabel || '', hasUrl: !!f.url, hasCipher: !!f.signatureCipher })) });
  } catch (e) {
    results.push({ method: 'watch-html', error: String(e).slice(0, 200) });
  }
  return json({ ok: true, videoId: vid, results: results });
}

// ==== parse-log v3 BEGIN ====
// 解析记录 + 拉黑 + 预览信息（各解析站共用同一份代码：allfeedback/shared/parse-log.js 是原件，改动后用 shared/pf-sync.mjs 同步）
// 存储：D1 数据库 parse_log（绑定名 PARSE_DB），表 parse_log / blocklist，建表语句见 allfeedback/shared/parse_log.sql。
// - 每次解析记一行：时间、站点、链接（去掉令牌类参数）、成功与否、状态码、失败原因（里面的链接也去令牌）、IP、归属地（request.cf）、
//   设备 ID、设备指纹、UA。失败行（ok=0）同时就是 allfeedback「解析失败」的数据来源，所以接了本模块的站不再需要 pf-recorder。
// - 只在「人机验证 + 频控都通过之后」才记：站点在 handleParse 里过了这两关时调用 plPass(request)，没调用的请求一律不记
//   （没过人机验证的刷接口请求不会写 D1，不会把每天的免费写入额度刷光）。
// - 只记「有效链接」：站点传入的 valid(input) 返回 false（空输入 / 不是本站链接 / 链接格式不对）就不记。
// - 设备 ID：前端首次访问在 localStorage 生成的随机 UUID，放在请求头 X-Device-Id；格式不对就当没有。
// - 设备指纹：前端用 canvas 渲染、屏幕尺寸/色深、时区、语言、CPU 核数、平台、UA 算 SHA-256 取前 32 位十六进制，
//   放在请求头 X-Device-Fp；尽力而为，格式不对就当没有。同型号同浏览器的设备常常算出同一个指纹。
// - 拉黑：最先查 blocklist（IP / IPv6 /64 / 设备 ID / 指纹）；命中返回 403「访问受限」，不调上游。
//   名单在每个 isolate 里缓存 60 秒；过期后先用旧名单放行/拦截，同时在后台（waitUntil）刷新，不让用户干等。
//   只有刚启动、手里还没有名单时才等一次（最多 1.5 秒）。D1 没绑定 / 查询出错 / 超时一律放行（fail open）。
//   被拉黑的请求按命中的名单项每分钟最多记一行（换设备头也不会多写）。
// - 下载 / 媒体代理用 pl.guard(...) 包一层：只查黑名单，不记。
// - 写入全部在 waitUntil 里、最多等 10 秒、出错吞掉，不影响解析响应。保留 30 天：由微博 Worker 的每日定时任务分批删除。
// - 预览卡片（v3）：解析成功处调用 plMeta(request, { cover, title, media })，成功行一起存 cover / title / media 三列：
//   cover 只收 https 图片链接（// 开头补 https:，http: 升成 https:），超过 500 字丢弃；title 去控制字符、合并空白、≤120 字；
//   media 只收 video / image / images / mix / audio / live。三列由 shared/migrations/2026-11-19-preview.sql 加上；
//   迁移前写入会报「没有这一列」，此时退回旧列再写一次（本 isolate 10 分钟内直接写旧列），记录不会丢。
// - 开关：PARSE_LOG_OFF=1 时不写记录（黑名单照常检查）。
// - 预览部署（<分支或哈希>.<项目>.pages.dev）不提供解析：直接 403。确实要测，给预览环境加 PARSE_ON_PREVIEW=1。
const PL_BLOCK_TTL_MS = 60000;
const PL_BLOCK_RETRY_MS = 10000;
const PL_BLOCK_TIMEOUT_MS = 1500;
const PL_WRITE_TIMEOUT_MS = 10000;
const PL_RETENTION_MS = 30 * 86400 * 1000;
const PL_BLOCK_MSG = '访问受限';
const PL_FP_RE = /^[0-9a-f]{32}$/;
const PL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PL_KEEP_PARAMS = new Set(['v', 'p', 'id', 'vid', 'bvid', 'aid', 'aweme_id', 'modal_id', 'item_id', 'photoid', 'list', 'index']);
const PL_URL_RE = /https?:\/\/[^\s"'<>\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]+/gi;
const PL_PASSED = new WeakSet();
const PL_META = new WeakMap();
const PL_MEDIA = new Set(['video', 'image', 'images', 'mix', 'audio', 'live']);
const PL_NOCOL_RETRY_MS = 600000;
const PL_COLS = 'ts, site, url, ok, status, reason, ip, country, region, city, device_id, fp, ua';

// 站点在人机验证 + 频控都通过后调用：之后这次解析才会被记录
function plPass(request) {
  try { if (request && typeof request === 'object') PL_PASSED.add(request); } catch {}
}
// 去掉控制字符、零宽 / 方向控制符，合并空白
function plText(v) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();
}
// 预览信息白名单：{ cover, title, media }，不合格的字段给空串
function plCleanMeta(meta) {
  const m = meta && typeof meta === 'object' ? meta : {};
  let cover = typeof m.cover === 'string' ? plText(m.cover) : '';
  if (/^\/\//.test(cover)) cover = 'https:' + cover;
  else if (/^http:\/\//i.test(cover)) cover = 'https://' + cover.slice(7);
  if (cover) {
    try {
      const u = new URL(cover);
      cover = u.protocol === 'https:' && !u.username && !u.password && u.hostname ? u.toString() : '';
    } catch { cover = ''; }
  }
  if (cover.length > 500) cover = '';
  const title = Array.from(typeof m.title === 'string' || typeof m.title === 'number' ? plText(m.title) : '').slice(0, 120).join('');
  const media = String(m.media == null ? '' : m.media).trim().toLowerCase();
  return { cover, title, media: PL_MEDIA.has(media) ? media : '' };
}
// 站点在解析成功、拿到结果后调用：这次成功记录会带上封面 / 标题 / 类型。出错一律吞掉，不影响解析
function plMeta(request, meta) {
  try {
    if (!request || typeof request !== 'object') return;
    const m = plCleanMeta(meta);
    if (m.cover || m.title || m.media) PL_META.set(request, m);
  } catch {}
}
function plDevice(request) {
  const v = String(request.headers.get('x-device-id') || '').trim().toLowerCase();
  return PL_UUID_RE.test(v) ? v : '';
}
function plFp(request) {
  const v = String(request.headers.get('x-device-fp') || '').trim().toLowerCase();
  return PL_FP_RE.test(v) ? v : '';
}
function plIp(request) {
  return String(request.headers.get('cf-connecting-ip') || '').trim().toLowerCase().slice(0, 64);
}
// IPv6 按 /64 归一（同一用户的 IPv6 后半段经常变）；IPv4 原样
function plIp64(ip) {
  ip = String(ip || '').trim().toLowerCase();
  if (!ip.includes(':')) return ip;
  let s = ip.split('%')[0];
  const v4 = s.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4 && /^::(ffff:)?[\d.]+$/.test(s)) return v4[1];
  if (v4) s = s.slice(0, -v4[1].length) + '0:0';
  const halves = s.split('::');
  const head = halves[0] ? halves[0].split(':') : [];
  let parts = head;
  if (halves.length > 1) {
    const tail = halves[1] ? halves[1].split(':') : [];
    parts = head.concat(Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), tail);
  }
  parts = parts.slice(0, 4).map((x) => (parseInt(x || '0', 16) || 0).toString(16));
  while (parts.length < 4) parts.push('0');
  return parts.join(':') + '::/64';
}
function plCleanOne(raw) {
  raw = String(raw || '').replace(/[),.;!?\]}>»」』】，。；：？！）、]+$/, '');
  let u;
  try { u = new URL(raw); } catch { return ''; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
  u.username = '';
  u.password = '';
  u.hash = '';
  const keep = new URLSearchParams();
  for (const [k, v] of u.searchParams) if (PL_KEEP_PARAMS.has(k.toLowerCase()) && v.length <= 64) keep.append(k, v);
  const qs = keep.toString();
  u.search = qs ? '?' + qs : '';
  return u.toString().slice(0, 300);
}
function plCleanUrl(text) {
  const m = String(text || '').match(/https?:\/\/[^\s"'<>]+/i);
  return m ? plCleanOne(m[0]) : '';
}
// 失败原因里出现的链接也去掉令牌（上游报错经常把请求地址连同令牌一起带出来）
function plScrub(text, max) {
  const s = String(text == null ? '' : text).replace(PL_URL_RE, (m) => {
    const tail = (m.match(/[),.;!?\]}>»」』】，。；：？！）、]+$/) || [''])[0];
    return (plCleanOne(m) || '[链接]') + tail;
  });
  return s.replace(/\s+/g, ' ').trim().slice(0, max || 160);
}
async function plInput(request) {
  const u = new URL(request.url);
  let s = u.searchParams.get('url') || u.searchParams.get('text') || '';
  if (!s && request.method === 'POST' && Number(request.headers.get('content-length') || 0) <= 65536) {
    try {
      const b = await request.clone().json();
      if (b && typeof b === 'object') s = String(b.url || b.link || b.text || '');
    } catch {}
  }
  return String(s).slice(0, 2000);
}
function plFlag(v) {
  return /^(1|true|yes|on)$/i.test(String(v == null ? '' : v).trim());
}
function plIsPreview(request, env) {
  if (env && plFlag(env.PARSE_ON_PREVIEW)) return false;
  let h = '';
  try { h = new URL(request.url).hostname.toLowerCase(); } catch { return false; }
  return /\.pages\.dev$/.test(h) && h.split('.').length > 3;
}
function plJson(obj, status) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}
function plPreviewResponse() {
  const msg = '预览环境不提供解析，请到正式站使用';
  return plJson({ ok: false, code: -1, error: msg, msg }, 403);
}
function plWithTimeout(p, ms) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout')), ms); })]).finally(() => clearTimeout(t));
}
function createParseLog(site, opts) {
  opts = opts || {};
  const now = opts.now || (() => Date.now());
  const valid = typeof opts.valid === 'function' ? opts.valid : null;
  const cache = { set: null, at: 0, pending: null };
  let noMetaAt = -Infinity; // 上次发现 parse_log 还没有 cover/title/media 列的时间（迁移前）
  const blockLogged = new Map(); // 命中的名单项 → 上次记录时间（每分钟最多记一行）

  function refresh(db) {
    if (cache.pending) return cache.pending;
    cache.pending = (async () => {
      try {
        const r = await plWithTimeout(db.prepare('SELECT type, value FROM blocklist LIMIT 5000').all(), PL_BLOCK_TIMEOUT_MS);
        const set = new Set();
        for (const x of (r && r.results) || []) set.add(String(x.type) + ':' + String(x.value));
        cache.set = set;
        cache.at = now();
      } catch {
        // 读失败：放行，10 秒后再试；有旧名单就继续用旧的
        if (!cache.set) cache.set = new Set();
        cache.at = now() - PL_BLOCK_TTL_MS + PL_BLOCK_RETRY_MS;
      }
    })().finally(() => { cache.pending = null; });
    return cache.pending;
  }
  // 命中返回名单项（如 'ip:1.2.3.4'），没命中返回 ''
  async function blockedBy(env, ctx, ip, device, fp) {
    const db = env && env.PARSE_DB;
    if (!db || typeof db.prepare !== 'function') return '';
    if (!cache.set) await refresh(db); // 刚启动：等一次（最多 1.5 秒）
    else if (now() - cache.at >= PL_BLOCK_TTL_MS && !cache.pending) {
      const job = refresh(db); // 过期：先用旧名单，后台刷新
      if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(job);
    }
    const s = cache.set;
    if (!s || !s.size) return '';
    if (ip && s.has('ip:' + ip)) return 'ip:' + ip;
    if (ip && ip.includes(':') && s.has('ip:' + plIp64(ip))) return 'ip:' + plIp64(ip);
    if (device && s.has('device:' + device)) return 'device:' + device;
    if (fp && s.has('fp:' + fp)) return 'fp:' + fp;
    return '';
  }
  async function isBlocked(env, ip, device, fp, ctx) {
    try { return !!(await blockedBy(env, ctx, ip, device, fp)); } catch { return false; }
  }
  function write(env, ctx, row) {
    const db = env && env.PARSE_DB;
    if (!db || typeof db.prepare !== 'function' || plFlag(env.PARSE_LOG_OFF)) return null;
    const job = (async () => {
      try {
        const vals = [row.ts, site, row.url, row.ok ? 1 : 0, row.status, row.reason, row.ip, row.country, row.region, row.city, row.device, row.fp, row.ua];
        const meta = row.meta;
        const legacy = () => plWithTimeout(
          db.prepare('INSERT INTO parse_log (' + PL_COLS + ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(...vals).run(), PL_WRITE_TIMEOUT_MS);
        if (!meta || !(meta.cover || meta.title || meta.media) || now() - noMetaAt < PL_NOCOL_RETRY_MS) { await legacy(); return; }
        try {
          await plWithTimeout(
            db.prepare('INSERT INTO parse_log (' + PL_COLS + ', cover, title, media) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
              .bind(...vals, meta.cover, meta.title, meta.media).run(),
            PL_WRITE_TIMEOUT_MS);
        } catch (e) {
          // 迁移前没有这三列：退回旧列再写一次（只在明确是「缺列」时重试，超时等别的错误不重试，避免重复写）
          if (!/no column named|no such column|has no column/i.test(String((e && e.message) || e))) throw e;
          noMetaAt = now();
          await legacy();
        }
      } catch {}
    })();
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(job);
    return job;
  }
  function baseRow(request, input) {
    const cf = request.cf || {};
    const s = (v, n) => String(v == null ? '' : v).slice(0, n);
    return {
      ts: now(), url: plCleanUrl(input), ip: plIp(request), device: plDevice(request), fp: plFp(request),
      country: s(cf.country, 8).toUpperCase().replace(/[^A-Z]/g, ''), region: s(cf.region, 60), city: s(cf.city, 60),
      ua: s(request.headers.get('user-agent'), 200),
    };
  }
  const blockedResponse = () => plJson({ ok: false, code: -1, error: PL_BLOCK_MSG, msg: PL_BLOCK_MSG }, 403);
  async function check(request, env, ctx) {
    let hit = '';
    try { hit = await blockedBy(env, ctx, plIp(request), plDevice(request), plFp(request)); } catch { hit = ''; }
    return hit;
  }
  // 下载 / 媒体代理：只查黑名单，不记
  async function guard(request, env, ctx, run) {
    if (await check(request, env, ctx)) return blockedResponse();
    return run();
  }
  // 用法：return pl.wrap(request, env, ctx, () => handleParse(request, env, ctx));  handleParse 里过了人机验证和频控后调 plPass(request)，
  // 解析成功拿到结果后调 plMeta(request, { cover, title, media })
  async function wrap(request, env, ctx, run) {
    if (plIsPreview(request, env)) return plPreviewResponse();
    let input = '';
    try { input = await plInput(request); } catch {}
    const hit = await check(request, env, ctx);
    if (hit) {
      try {
        const t = now();
        if (!(t - (blockLogged.get(hit) || 0) < 60000)) {
          if (blockLogged.size > 500) blockLogged.clear();
          blockLogged.set(hit, t);
          write(env, ctx, { ...baseRow(request, input), ok: false, status: 403, reason: '已拉黑，拒绝解析' });
        }
      } catch {}
      return blockedResponse();
    }
    // 无效链接（空 / 不是本站 / 格式不对）：照常交给站点处理（它会 400），但不记
    let record = !!(env && env.PARSE_DB) && !plFlag(env && env.PARSE_LOG_OFF);
    if (record && valid) { try { record = !!valid(input); } catch { record = false; } }
    if (!record) return run();
    let resp;
    try {
      resp = await run();
    } catch (e) {
      try { if (PL_PASSED.has(request)) write(env, ctx, { ...baseRow(request, input), ok: false, status: 500, reason: plScrub((e && e.message) || e) }); } catch {}
      throw e;
    }
    try {
      if (resp && PL_PASSED.has(request)) {
        const row = baseRow(request, input);
        const status = resp.status;
        const isJson = (resp.headers.get('content-type') || '').toLowerCase().includes('json');
        const clone = isJson ? resp.clone() : null;
        const job = (async () => {
          let body = null;
          if (clone) { try { body = await clone.json(); } catch {} }
          // 失败：非 2xx，或 ok:false，或 code 不是 0 / 200（TikTok 成功 code=0，微博成功 code=200）；
          // 微博 code=200 但 msg='empty'（没有图片 / 视频）也算失败（v3 起并入原件，以前只在微博站的副本里）
          const empty = !!(body && body.code === 200 && body.msg === 'empty');
          const failed = empty || status >= 300 || !!(body && (body.ok === false || (typeof body.code === 'number' && body.code !== 0 && body.code !== 200)));
          const msg = empty ? '没有解析到图片或视频' : failed ? plScrub((body && (body.error || body.msg || body.message)) || ('HTTP ' + status)) : '';
          const meta = failed ? null : PL_META.get(request) || null;
          await write(env, ctx, { ...row, ok: !failed, status, reason: msg, meta });
        })().catch(() => {});
        if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(job);
      }
    } catch {}
    return resp;
  }
  return { wrap, guard, isBlocked, write, _cache: cache };
}
// ==== parse-log v3 END ====
// 只记有效链接：和 handleParse 开头的本地校验同一套判断（空 / 不是本站链接 → 站点自己 400，不记）
const pl = createParseLog('youtube', { valid: (t) => { const l = (String(t).match(/https?:\/\/[^\s"'<>]+/) || [])[0] || ''; return !!String(t).trim() && (!l || isYouTubeUrl(l)); } });

/* ================= 路由 ================= */
function routeHumanGated(pathname, request, env, ctx) {
  if (pathname === '/api/human-pass') return json({ok:true});
  // 预览部署（<分支或哈希>.youtubejiexisite.pages.dev）不提供解析 / 下载类接口（预览没配人机验证，免得变成公开接口）
  if (plIsPreview(request, env)) return plPreviewResponse();
  if (pathname === '/api/parse') return pl.wrap(request, env, ctx, () => handleParse(request, env, ctx));
  // 下载类接口也查黑名单（只查不记）
  if (pathname === '/api/ytdl') return pl.guard(request, env, ctx, () => handleYtDl(request, env));
  if (pathname === '/api/yt1080-start') return pl.guard(request, env, ctx, () => handleYt1080Start(request, env));
  if (pathname === '/api/yt-direct') return pl.guard(request, env, ctx, () => handleYtDirect(request, env));
  return pl.guard(request, env, ctx, () => handleYtHd(request, env)); // /api/yt-hd
}

// ==== live-chat v1 BEGIN ====
function createLiveChat(site, opts = {}) {
  const SAFE_SITE = /^[a-z0-9_-]{1,32}$/.test(String(site || '')) ? String(site) : 'other';
  const TYPE_TO_EXT = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/pjpeg': 'jpg',
    'image/gif': 'gif', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif',
    'image/avif': 'avif', 'image/bmp': 'bmp',
    'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/ogg': 'ogv',
    'video/x-matroska': 'mkv', 'video/x-m4v': 'm4v', 'video/3gpp': '3gp', 'video/3gpp2': '3g2',
  };
  const PET_FILES = new Set(['idle.webp', 'interact.webp', 'happy.webp']);
  const SID_RE = /^ch_[a-z0-9_]{6,64}$/;
  const TOKEN_RE = /^[a-f0-9]{32,96}$/;
  const CHAT_COOKIE = 'cl_chat_auth';
  const FILE_MAX = 20 * 1024 * 1024;
  const JSON_BODY_MAX = 16 * 1024;
  const FORM_BODY_MAX = FILE_MAX + 512 * 1024;
  const BODY_MAX = 2000;
  const ONLINE_WINDOW_MS = 35000;
  const DAILY_MSG_LIMIT = 120;
  const DAILY_SESSION_LIMIT = 10;
  const DAILY_UPLOAD_LIMIT = 20;
  const MSG_COOLDOWN_MS = 1200;
  const HUMAN_PASS_TTL_MS = 15 * 60 * 1000;
  const now = opts.now || (() => Date.now());

  const lcJson = (data, status = 200, extraHeaders) => {
    const h = new Headers({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) h.append(k, v);
    }
    return new Response(JSON.stringify(data), { status, headers: h });
  };

  const lcStr = (v, n) => String(v == null ? '' : v).slice(0, n);
  const lcCleanPreview = (v) =>
    Array.from(String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim())
      .slice(0, 120)
      .join('');

  const lcCleanName = (v, fallback) => {
    let s = String(v == null ? '' : v).split(/[\/\\]/).pop() || '';
    s = s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff"<>|:*?]/g, '').replace(/\s+/g, ' ').trim();
    return (s || fallback || 'file').slice(0, 120);
  };

  const lcFlag = (v) => /^(1|true|yes|on)$/i.test(String(v == null ? '' : v).trim());
  const lcNormType = (t) => String(t || '').toLowerCase().split(';')[0].trim();
  const lcSafeType = (t) => Object.prototype.hasOwnProperty.call(TYPE_TO_EXT, lcNormType(t));

  function lcMatchMagic(type, bytes) {
    if (!bytes || bytes.length < 4) return false;
    const t = lcNormType(type);
    const hasFtyp = () => bytes.length >= 8 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70;
    if (t === 'image/png') return bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47 && bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A;
    if (t === 'image/jpeg' || t === 'image/jpg' || t === 'image/pjpeg') return bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF;
    if (t === 'image/gif') return bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38;
    if (t === 'image/webp') return bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
    if (t === 'image/bmp') return bytes[0] === 0x42 && bytes[1] === 0x4D;
    if (t === 'image/heic' || t === 'image/heif' || t === 'image/avif') return hasFtyp();
    if (t === 'video/mp4' || t === 'video/quicktime' || t === 'video/x-m4v' || t === 'video/3gpp' || t === 'video/3gpp2') return hasFtyp();
    if (t === 'video/webm' || t === 'video/x-matroska') return bytes[0] === 0x1A && bytes[1] === 0x45 && bytes[2] === 0xDF && bytes[3] === 0xA3;
    if (t === 'video/ogg') return bytes[0] === 0x4F && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53;
    return false;
  }

  function lcSafePage(p, ownOrigin) {
    p = lcStr(p, 300).trim();
    try {
      const u = new URL(p);
      if ((u.protocol === 'https:' || u.protocol === 'http:') && u.origin === ownOrigin) {
        return (u.origin + u.pathname).slice(0, 300);
      }
    } catch {}
    return (ownOrigin + '/').slice(0, 300);
  }

  function lcIpKey(ip) {
    ip = String(ip || '').trim().toLowerCase();
    if (!ip.includes(':')) return ip;
    let s = ip.split('%')[0];
    const v4 = s.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (v4 && /^::(ffff:)?[\d.]+$/.test(s)) return v4[1];
    if (v4) s = s.slice(0, -v4[1].length) + '0:0';
    const halves = s.split('::');
    const head = halves[0] ? halves[0].split(':') : [];
    let parts = head;
    if (halves.length > 1) {
      const tail = halves[1] ? halves[1].split(':') : [];
      parts = head.concat(Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), tail);
    }
    parts = parts.slice(0, 4).map((x) => (parseInt(x || '0', 16) || 0).toString(16));
    while (parts.length < 4) parts.push('0');
    return parts.join(':') + '::/64';
  }

  function lcSafeEqual(a, b) {
    a = String(a || '');
    b = String(b || '');
    if (a.length !== b.length) return false;
    let x = 0;
    for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return x === 0;
  }

  function lcRandHex(bytes) {
    const buf = new Uint8Array(bytes);
    crypto.getRandomValues(buf);
    let out = '';
    for (const b of buf) out += b.toString(16).padStart(2, '0');
    return out;
  }

  async function lcSha256(str) {
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(str)));
    let out = '';
    for (const b of new Uint8Array(d)) out += b.toString(16).padStart(2, '0');
    return out;
  }

  function lcSameOrigin(request, requireProof) {
    const sfs = request.headers.get('Sec-Fetch-Site');
    if (sfs && sfs !== 'same-origin') return false;
    const o = request.headers.get('Origin');
    const own = new URL(request.url).origin;
    if (o && o !== own) return false;
    if (requireProof && !o && sfs !== 'same-origin') return false;
    return true;
  }

  function lcReadAuthCookie(request) {
    const raw = request.headers.get('Cookie') || '';
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0 && part.slice(0, idx).trim() === CHAT_COOKIE) {
        const val = part.slice(idx + 1).trim();
        const dot = val.indexOf('.');
        if (dot > 0) return { sid: val.slice(0, dot), token: val.slice(dot + 1) };
      }
    }
    return { sid: '', token: '' };
  }

  function lcMakeAuthCookie(sid, token) {
    return CHAT_COOKIE + '=' + sid + '.' + token + '; Path=/api/chat; Max-Age=2592000; HttpOnly; Secure; SameSite=Strict';
  }

  function lcTokenFor(request, sid) {
    const hdr = request.headers.get('X-Chat-Token') || '';
    if (hdr) return hdr;
    const ck = lcReadAuthCookie(request);
    if (ck.sid && ck.token && (!sid || ck.sid === sid)) return ck.token;
    return '';
  }

  async function getAdminPresence(db) {
    try {
      const r = await db.prepare("SELECT last_seen FROM chat_presence WHERE k = 'admin'").first();
      // A negative timestamp preserves the last heartbeat after explicit logout.
      const ts = Number(r && r.last_seen);
      if (Number.isFinite(ts) && ts !== 0) {
        const age = Math.max(0, now() - Math.abs(ts));
        return {
          adminOnline: ts > 0 && age < ONLINE_WINDOW_MS,
          adminLastSeenMinutesAgo: Math.floor(age / 60000),
        };
      }
    } catch {}
    return { adminOnline: false, adminLastSeenMinutesAgo: null };
  }

  async function authSession(db, sid, token) {
    if (!SID_RE.test(sid) || !TOKEN_RE.test(token)) return { ok: false, exists: false, row: null };
    const row = await db.prepare('SELECT id, token_hash, status, unread_user FROM chat_sessions WHERE id = ?').bind(sid).first();
    if (!row) return { ok: true, exists: false, row: null };
    const hash = await lcSha256(token);
    if (!lcSafeEqual(hash, row.token_hash)) return { ok: false, exists: true, row: null };
    return { ok: true, exists: true, row };
  }

  async function isBlocked(db, rawIp, deviceId, fp) {
    const conds = [], args = [];
    const ip = String(rawIp || '').trim().toLowerCase();
    const ip64 = lcIpKey(ip);
    if (ip) { conds.push("(type = 'ip' AND value = ?)"); args.push(ip); }
    if (ip64 && ip64 !== ip) { conds.push("(type = 'ip' AND value = ?)"); args.push(ip64); }
    const dev = String(deviceId || '').trim().toLowerCase();
    if (dev) { conds.push("(type = 'device' AND value = ?)"); args.push(dev); }
    const f = String(fp || '').trim().toLowerCase();
    if (/^[0-9a-f]{32}$/.test(f)) { conds.push("(type = 'fp' AND value = ?)"); args.push(f); }
    if (!conds.length) return false;
    try {
      const r = await db.prepare('SELECT 1 AS hit FROM blocklist WHERE ' + conds.join(' OR ') + ' LIMIT 1').bind(...args).first();
      return !!(r && r.hit);
    } catch {
      return false;
    }
  }

  function lcTurnstileRequired(env) {
    return !(env && lcFlag(env.TURNSTILE_DISABLED));
  }

  async function hasHumanPass(db, sid, rawIp) {
    const ip = lcIpKey(rawIp);
    if (!sid || !ip) return false;
    try {
      const r = await db.prepare('SELECT exp FROM rate_counter WHERE k = ?').bind('chat_hp:' + sid + ':' + ip).first();
      return !!(r && Number(r.exp) > now());
    } catch {
      return false;
    }
  }

  async function grantHumanPass(db, sid, rawIp) {
    const ip = lcIpKey(rawIp);
    if (!sid || !ip) return;
    const t = now();
    try {
      await db.prepare(
        'INSERT INTO rate_counter (k, n, last, exp) VALUES (?, 1, ?, ?) ' +
        'ON CONFLICT(k) DO UPDATE SET n = n + 1, last = excluded.last, exp = excluded.exp'
      ).bind('chat_hp:' + sid + ':' + ip, t, t + HUMAN_PASS_TTL_MS).run();
    } catch {}
  }

  async function verifyTurnstile(token, env, request) {
    const secret = String((env && env.TURNSTILE_SECRET_KEY) || '').trim();
    if (!secret) return { ok: false, status: 503, code: 'HUMAN_UNAVAILABLE', error: '人机验证未就绪，请稍后再试' };
    token = String(token || '').trim();
    if (!token || token.length > 2048) return { ok: false, status: 400, code: 'HUMAN_REQUIRED', error: '请先完成人机验证后再发送' };
    try {
      const fd = new URLSearchParams();
      fd.set('secret', secret);
      fd.set('response', token);
      const ip = request.headers.get('cf-connecting-ip') || '';
      if (ip) fd.set('remoteip', ip);
      const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        body: fd,
        signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) return { ok: false, status: 503, code: 'HUMAN_UNAVAILABLE', error: '人机验证服务繁忙，请稍后重试' };
      const j = await r.json().catch(() => null);
      if (!j || j.success !== true) return { ok: false, status: 403, code: 'HUMAN_FAILED', error: '人机验证未通过，请重新验证后再发送' };
      const reqHost = new URL(request.url).hostname.toLowerCase();
      if (j.hostname && String(j.hostname).toLowerCase() !== reqHost) {
        return { ok: false, status: 403, code: 'HUMAN_FAILED', error: '人机验证域名不匹配，请刷新页面重试' };
      }
      return { ok: true };
    } catch {
      return { ok: false, status: 503, code: 'HUMAN_UNAVAILABLE', error: '人机验证服务繁忙，请稍后重试' };
    }
  }

  async function takeDailyCounter(db, key, limit, cooldownMs, limitMsg, coolMsg) {
    const t = now();
    const cutoff = cooldownMs > 0 ? t - cooldownMs : t + 1;
    try {
      const got = await db.prepare(
        'INSERT INTO rate_counter (k, n, last, exp) VALUES (?, 1, ?, ?) ' +
        'ON CONFLICT(k) DO UPDATE SET n = n + 1, last = excluded.last ' +
        'WHERE rate_counter.n < ? AND rate_counter.last <= ? RETURNING n'
      ).bind(key, t, t + 2 * 86400000, limit, cutoff).first();
      if (got) return { ok: true };
      const cur = await db.prepare('SELECT n, last FROM rate_counter WHERE k = ?').bind(key).first();
      if (cur && Number(cur.n) >= limit) return { ok: false, status: 429, error: limitMsg };
      return { ok: false, status: 429, error: coolMsg };
    } catch {
      return { ok: false, status: 503, error: '服务繁忙，请稍后重试' };
    }
  }

  async function takeMsgQuota(db, rawIp) {
    const ip = lcIpKey(rawIp);
    if (!ip) return { ok: false, status: 503, error: '无法识别客户端，请稍后重试' };
    const day = new Date(now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    return takeDailyCounter(db, 'chat:' + ip + ':' + day, DAILY_MSG_LIMIT, MSG_COOLDOWN_MS, '今日发送消息过多，请明天再试', '发送太快了，请稍等一下');
  }

  async function takeSessionQuota(db, rawIp) {
    const ip = lcIpKey(rawIp);
    if (!ip) return { ok: false, status: 503, error: '无法识别客户端，请稍后重试' };
    const day = new Date(now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    return takeDailyCounter(db, 'chat_sess:' + ip + ':' + day, DAILY_SESSION_LIMIT, 0, '今日新建对话过多，请明天再试', '操作太频繁，请稍后重试');
  }

  async function takeUploadQuota(db, rawIp) {
    const ip = lcIpKey(rawIp);
    if (!ip) return { ok: false, status: 503, error: '无法识别客户端，请稍后重试' };
    const day = new Date(now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    return takeDailyCounter(db, 'chat_up:' + ip + ':' + day, DAILY_UPLOAD_LIMIT, 0, '今日发送图片/视频次数已达上限，请明天再试', '上传太快了，请稍后重试');
  }

  async function handlePetAsset(file, env) {
    if (!PET_FILES.has(file)) return new Response('Not Found', { status: 404 });
    if (!env || !env.FEEDBACK_BUCKET) return new Response('未绑定存储', { status: 500 });
    const obj = await env.FEEDBACK_BUCKET.get('pet/' + file);
    if (!obj) return new Response('素材未上传', { status: 404 });
    const h = new Headers({
      'Content-Type': 'image/webp',
      'Cache-Control': 'public, max-age=604800',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    if (obj.size) h.set('Content-Length', String(obj.size));
    return new Response(obj.body, { status: 200, headers: h });
  }

  async function handleStatus(request, env) {
    const db = env && env.PARSE_DB;
    if (!db || typeof db.prepare !== 'function') return lcJson({ ok: false, error: '对话服务暂不可用' }, 503);
    const sp = new URL(request.url).searchParams;
    const sid = sp.get('sessionId') || '';
    const token = lcTokenFor(request, sid);
    const adminPresence = await getAdminPresence(db);
    const humanRequired = lcTurnstileRequired(env);
    let unreadUser = 0, sessionStatus = '', exists = false, humanVerified = !humanRequired;
    if (sid && token) {
      const auth = await authSession(db, sid, token);
      if (auth.ok && auth.exists && auth.row) {
        exists = true;
        unreadUser = Number(auth.row.unread_user) || 0;
        sessionStatus = auth.row.status || 'open';
        if (humanRequired) {
          humanVerified = await hasHumanPass(db, sid, request.headers.get('cf-connecting-ip') || '');
        }
      }
    }
    return lcJson({ ok: true, ...adminPresence, unreadUser, sessionStatus, exists, humanRequired, humanVerified });
  }

  async function handleMessages(request, env) {
    const db = env && env.PARSE_DB;
    if (!db || typeof db.prepare !== 'function') return lcJson({ ok: false, error: '对话服务暂不可用' }, 503);
    const clientIp = request.headers.get('cf-connecting-ip') || '';
    const fp = request.headers.get('X-Device-Fp') || '';
    if (await isBlocked(db, clientIp, '', fp)) return lcJson({ ok: false, error: '访问受限' }, 403);
    const sp = new URL(request.url).searchParams;
    const sid = sp.get('sessionId') || '';
    const token = lcTokenFor(request, sid);
    const afterId = Math.max(0, parseInt(sp.get('afterId') || '0', 10) || 0);
    const adminPresence = await getAdminPresence(db);
    const auth = await authSession(db, sid, token);
    if (!auth.ok) return lcJson({ ok: false, error: '会话校验失败' }, 403);
    if (!auth.exists) return lcJson({ ok: true, exists: false, ...adminPresence, status: '', messages: [] });
    const rows = await db.prepare(
      'SELECT id, sender, body, att_key, att_type, att_name, att_size, created_at FROM chat_messages WHERE session_id = ? AND id > ? ORDER BY id ASC LIMIT 100'
    ).bind(sid, afterId).all();
    const list = ((rows && rows.results) || []).map((m) => ({
      id: Number(m.id),
      sender: m.sender,
      body: m.body || '',
      attKey: m.att_key || '',
      attType: m.att_type || '',
      attName: m.att_name || '',
      attSize: Number(m.att_size) || 0,
      createdAt: Number(m.created_at) || 0,
    }));
    if (Number(auth.row.unread_user) > 0) {
      try { await db.prepare('UPDATE chat_sessions SET unread_user = 0 WHERE id = ?').bind(sid).run(); } catch {}
    }
    return lcJson(
      { ok: true, exists: true, status: auth.row.status || 'open', ...adminPresence, messages: list },
      200,
      { 'Set-Cookie': lcMakeAuthCookie(sid, token) }
    );
  }

  async function handleSend(request, env) {
    if (request.method !== 'POST') return lcJson({ ok: false, error: '方法不支持' }, 405);
    if (!lcSameOrigin(request, true)) return lcJson({ ok: false, error: '禁止跨站请求' }, 403);
    const db = env && env.PARSE_DB;
    if (!db || typeof db.prepare !== 'function') return lcJson({ ok: false, error: '对话服务暂不可用' }, 503);

    const ct = (request.headers.get('content-type') || '').toLowerCase();
    const isMultipart = ct.includes('multipart/form-data');
    const isJsonReq = ct.includes('application/json');
    if (!isMultipart && !isJsonReq) return lcJson({ ok: false, error: '请求格式错误' }, 415);

    const declaredLen = Number(request.headers.get('content-length') || 0);
    if (Number.isFinite(declaredLen) && declaredLen > (isMultipart ? FORM_BODY_MAX : JSON_BODY_MAX)) {
      return lcJson({ ok: false, error: '请求内容过大' }, 413);
    }

    const ownOrigin = new URL(request.url).origin;
    let sid = '', token = request.headers.get('X-Chat-Token') || '', body = '', page = '', deviceId = '', file = null;
    let tsToken = request.headers.get('X-Turnstile-Token') || '';
    if (isMultipart) {
      let form;
      try { form = await request.formData(); } catch { return lcJson({ ok: false, error: '请求格式错误' }, 400); }
      sid = lcStr(form.get('sessionId'), 80).trim();
      if (!token) token = lcStr(form.get('token'), 120).trim();
      body = lcStr(form.get('body'), BODY_MAX + 1).trim();
      page = lcSafePage(form.get('page'), ownOrigin);
      deviceId = lcStr(form.get('deviceId'), 64).trim();
      if (!tsToken) tsToken = lcStr(form.get('cf-turnstile-response') || form.get('turnstile'), 2048).trim();
      const f = form.get('image');
      if (f && typeof f !== 'string' && f.size > 0) file = f;
    } else {
      let jsonBody;
      try { jsonBody = await request.json(); } catch { return lcJson({ ok: false, error: '请求格式错误' }, 400); }
      if (!jsonBody || typeof jsonBody !== 'object') return lcJson({ ok: false, error: '请求格式错误' }, 400);
      sid = lcStr(jsonBody.sessionId, 80).trim();
      if (!token) token = lcStr(jsonBody.token, 120).trim();
      body = lcStr(jsonBody.body, BODY_MAX + 1).trim();
      page = lcSafePage(jsonBody.page, ownOrigin);
      deviceId = lcStr(jsonBody.deviceId, 64).trim();
      if (!tsToken) tsToken = lcStr(jsonBody.turnstile || jsonBody['cf-turnstile-response'], 2048).trim();
    }
    if (!token && sid) token = lcTokenFor(request, sid);

    if (!body && !file) return lcJson({ ok: false, error: '请先输入消息或选择图片/视频' }, 400);
    if (body.length > BODY_MAX) return lcJson({ ok: false, error: '消息太长，请精简到 2000 字以内' }, 400);

    let attType = '';
    if (file) {
      attType = lcNormType(file.type);
      if (!lcSafeType(attType)) return lcJson({ ok: false, error: '目前只支持发送常见格式的图片和视频' }, 400);
      if (file.size > FILE_MAX) return lcJson({ ok: false, error: '单个文件不能超过 20MB' }, 400);
      if (!env.FEEDBACK_BUCKET) return lcJson({ ok: false, error: '附件功能暂未启用' }, 500);
      let headBytes;
      try { headBytes = new Uint8Array(await file.slice(0, 16).arrayBuffer()); } catch { headBytes = null; }
      if (!lcMatchMagic(attType, headBytes)) {
        return lcJson({ ok: false, error: '文件内容与所选图片/视频格式不符，已拒绝上传' }, 400);
      }
    }

    const clientIp = request.headers.get('cf-connecting-ip') || '';
    const fp = request.headers.get('X-Device-Fp') || '';
    if (await isBlocked(db, clientIp, deviceId, fp)) return lcJson({ ok: false, error: '访问受限' }, 403);

    let activeSid = '';
    if (sid && token) {
      const auth = await authSession(db, sid, token);
      if (!auth.ok) return lcJson({ ok: false, error: '会话校验失败，请刷新页面重试' }, 403);
      if (auth.exists) activeSid = sid;
    }

    // 发信息前人机验证：新会话必验；已有会话若 15 分钟内同 IP 已通过则免重复点，否则必须重新验证
    let verifiedNow = false;
    if (lcTurnstileRequired(env)) {
      const hasPass = activeSid ? await hasHumanPass(db, activeSid, clientIp) : false;
      if (!hasPass) {
        const vr = await verifyTurnstile(tsToken, env, request);
        if (!vr.ok) return lcJson({ ok: false, code: vr.code, error: vr.error }, vr.status);
        verifiedNow = true;
      }
    }

    const quota = await takeMsgQuota(db, clientIp);
    if (!quota.ok) return lcJson({ ok: false, error: quota.error }, quota.status || 429);

    if (!activeSid) {
      const sq = await takeSessionQuota(db, clientIp);
      if (!sq.ok) return lcJson({ ok: false, error: sq.error }, sq.status || 429);
    }
    if (file) {
      const uq = await takeUploadQuota(db, clientIp);
      if (!uq.ok) return lcJson({ ok: false, error: uq.error }, uq.status || 429);
    }

    const t = now();
    let newToken = '';
    let created = false;
    if (!activeSid) {
      activeSid = 'ch_' + t.toString(36) + '_' + lcRandHex(8);
      newToken = lcRandHex(24);
      const tokenHash = await lcSha256(newToken);
      const cf = request.cf || {};
      const country = lcStr(cf.country, 8).toUpperCase().replace(/[^A-Z]/g, '');
      const region = lcStr(cf.region, 60);
      const city = lcStr(cf.city, 60);
      const ua = lcStr(request.headers.get('user-agent'), 200);
      await db.prepare(
        'INSERT INTO chat_sessions (id, token_hash, site, page, ip, country, region, city, device_id, ua, status, unread_admin, unread_user, last_msg, last_sender, last_msg_at, created_at, updated_at) ' +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 0, 0, '', '', 0, ?, ?)"
      ).bind(activeSid, tokenHash, SAFE_SITE, page, lcStr(clientIp, 64), country, region, city, deviceId, ua, t, t).run();
      created = true;
    }

    if (verifiedNow) await grantHumanPass(db, activeSid, clientIp);

    let attKey = '', attName = '', attSize = 0;
    if (file) {
      const ext = TYPE_TO_EXT[attType] || 'bin';
      attKey = 'chat/' + activeSid + '/' + t + '_' + lcRandHex(4) + '.' + ext;
      attName = lcCleanName(file.name, 'file.' + ext);
      attSize = Number(file.size) || 0;
      try {
        await env.FEEDBACK_BUCKET.put(attKey, file.stream(), { httpMetadata: { contentType: attType } });
      } catch {
        if (created) { try { await db.prepare('DELETE FROM chat_sessions WHERE id = ?').bind(activeSid).run(); } catch {} }
        return lcJson({ ok: false, error: '附件上传失败，请稍后重试' }, 500);
      }
    }

    let msgId = 0;
    try {
      const ins = await db.prepare(
        "INSERT INTO chat_messages (session_id, sender, body, att_key, att_type, att_name, att_size, created_at) VALUES (?, 'user', ?, ?, ?, ?, ?, ?) RETURNING id"
      ).bind(activeSid, body, attKey, attType, attName, attSize, t).first();
      msgId = Number(ins && ins.id) || 0;
      const preview = lcCleanPreview(body || (attKey ? (attType.startsWith('video/') ? '[视频]' : '[图片]') : ''));
      await db.prepare(
        "UPDATE chat_sessions SET status = 'open', unread_admin = unread_admin + 1, last_msg = ?, last_sender = 'user', last_msg_at = ?, updated_at = ? WHERE id = ?"
      ).bind(preview, t, t, activeSid).run();
    } catch {
      if (attKey) { try { await env.FEEDBACK_BUCKET.delete(attKey); } catch {} }
      return lcJson({ ok: false, error: '消息保存失败，请稍后重试' }, 500);
    }

    const adminPresence = await getAdminPresence(db);
    const cookieToken = newToken || token;
    return lcJson(
      {
        ok: true,
        sessionId: activeSid,
        ...(newToken ? { token: newToken } : {}),
        ...adminPresence,
        humanVerified: true,
        message: { id: msgId, sender: 'user', body, attKey, attType, attName, attSize, createdAt: t },
      },
      200,
      cookieToken ? { 'Set-Cookie': lcMakeAuthCookie(activeSid, cookieToken) } : undefined
    );
  }

  async function handleFile(request, env) {
    if (request.method !== 'GET') return new Response('方法不支持', { status: 405 });
    const db = env && env.PARSE_DB;
    if (!db || !env.FEEDBACK_BUCKET) return new Response('未绑定存储', { status: 500 });
    const clientIp = request.headers.get('cf-connecting-ip') || '';
    if (await isBlocked(db, clientIp, '', request.headers.get('X-Device-Fp') || '')) {
      return new Response('访问受限', { status: 403 });
    }
    const sp = new URL(request.url).searchParams;
    const key = sp.get('key') || '';
    const sid = sp.get('sid') || '';
    const token = lcTokenFor(request, sid);
    const m = key.match(/^chat\/(ch_[a-z0-9_]{6,64})\/[A-Za-z0-9._-]{1,120}$/);
    if (!m || m[1] !== sid || key.includes('..')) return new Response('参数错误', { status: 400 });
    const auth = await authSession(db, sid, token);
    if (!auth.ok || !auth.exists) return new Response('无权访问', { status: 403 });
    let range = null;
    const rm = (request.headers.get('Range') || '').match(/^bytes=(\d*)-(\d*)$/);
    if (rm && (rm[1] || rm[2])) {
      if (rm[1]) { range = { offset: Number(rm[1]) }; if (rm[2]) range.length = Number(rm[2]) - Number(rm[1]) + 1; }
      else range = { suffix: Number(rm[2]) };
      if (range.length !== undefined && !(range.length > 0)) range = null;
    }
    let obj;
    try { obj = await env.FEEDBACK_BUCKET.get(key, range ? { range } : undefined); }
    catch { range = null; obj = await env.FEEDBACK_BUCKET.get(key); }
    if (!obj) return new Response('文件不存在', { status: 404 });
    const type = lcNormType(obj.httpMetadata && obj.httpMetadata.contentType);
    const h = new Headers({
      'Accept-Ranges': 'bytes',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'private, max-age=300',
    });
    if (lcSafeType(type)) {
      h.set('Content-Type', type);
    } else {
      h.set('Content-Type', 'application/octet-stream');
      h.set('Content-Disposition', 'attachment; filename="file.bin"');
    }
    let status = 200;
    if (range && obj.range && obj.size) {
      const r = obj.range;
      const start = r.suffix !== undefined ? Math.max(0, obj.size - r.suffix) : (r.offset || 0);
      const len = r.suffix !== undefined ? obj.size - start : (r.length !== undefined ? r.length : obj.size - start);
      const end = Math.min(obj.size - 1, start + len - 1);
      if (start >= obj.size) return new Response('范围无效', { status: 416, headers: { 'Content-Range': 'bytes */' + obj.size } });
      status = 206;
      h.set('Content-Range', 'bytes ' + start + '-' + end + '/' + obj.size);
      h.set('Content-Length', String(end - start + 1));
    } else if (obj.size) h.set('Content-Length', String(obj.size));
    return new Response(obj.body, { status, headers: h });
  }

  async function handle(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;
    if (p.startsWith('/api/pet/')) return handlePetAsset(p.slice('/api/pet/'.length), env);
    if (p === '/api/chat/status' && request.method === 'GET') return handleStatus(request, env);
    if (p === '/api/chat/messages' && request.method === 'GET') return handleMessages(request, env);
    if (p === '/api/chat/send') return handleSend(request, env);
    if (p === '/api/chat/file') return handleFile(request, env);
    return null;
  }

  return { handle };
}
// ==== live-chat v1 END ====
const liveChat = createLiveChat('youtube');

const app = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const chatResp = await liveChat.handle(request, env, ctx);
    if (chatResp) return chatResp;

    if (url.pathname === '/api/ping') return handlePing();
    if (url.pathname === '/api/server-status') return handleServerStatus(request, env, ctx);
    if (url.pathname === '/api/queue') return handleQueue(request, env, ctx);

    // 人机验证门禁（只拦解析类接口；状态 / 统计 / 静态文件不拦）
    if (HUMAN_PATHS.has(url.pathname)) {
      const gate = await checkHuman(request, env);
      if (gate.response) return url.pathname === '/api/parse'
        ? mediaUnconsumed(request, gate.response) : gate.response;
      return withSetCookie(await routeHumanGated(url.pathname, request, env, ctx), gate.setCookie, gate.tokenUsed);
    }
    if (url.pathname === '/api/yt1080-status') return handleYt1080Status(request, env);
    if (url.pathname === '/api/yt1080-file') return pl.guard(request, env, ctx, () => handleYt1080File(request, env));

    if (url.pathname === '/api/diag')
      return json({
        ok: true,
        hasApiKey: !!(env.REDFOX_API_KEY || '').trim(),
        hasAssets: typeof env.ASSETS?.fetch === 'function',
        hasMergeToken: !!(env.YT_MERGE_TOKEN || '').trim(),
        hasYtCookies: !!(env.YT_COOKIES || env.YT_COOKIE || '').trim(),
        hasYtPoToken: !!(env.YT_PO_TOKEN || env.YT_POT || '').trim(),
      });

    // Turnstile 公开 site key 下发
    if (url.pathname === '/api/turnstile-key')
      // required：服务器是否要求人机验证（只是布尔值，不含任何密钥）。前端据此区分「没配置」和「配了但 site key 缺失」
      return json({ ok: true, siteKey: (env.TURNSTILE_SITE_KEY || '').trim(), required: !!(env.TURNSTILE_SECRET_KEY || '').trim(), attach: !!env.FEEDBACK_BUCKET });

    // 本站解析次数
    if (url.pathname === '/api/stats') {
      if (!env.FEEDBACK_KV) return json({ ok: true, bound: false, parseCount: null, error: '未绑定 KV' });
      let n = null;
      try {
        n = Number((await env.FEEDBACK_KV.get('stats_parse_youtube')) || 0);
      } catch {}
      return json({ ok: true, bound: true, parseCount: n });
    }

    if (url.pathname === '/api/stats-all') return handleStatsAll(request, env);
    if (url.pathname === '/api/parse-quota') return handleParseQuota(request, env);
    if (url.pathname === '/api/geo-stats') return handleGeoStats(request, env);
    if (url.pathname === '/api/parse-history') return handleParseHistory(request, env);
    if (url.pathname === '/dashboard') return serveAdminPage(request, env, DASHBOARD_HTML);
    if (url.pathname === '/api/admin/login') return handleAdminLogin(request, env);
    if (url.pathname === '/api/admin/logout') return handleAdminLogout(request, env);

    if (env.ASSETS && typeof env.ASSETS.fetch === 'function') {
      try {
        return await env.ASSETS.fetch(request);
      } catch {}
    }
    return new Response('Not Found', { status: 404 });
  },
};

// 所有 /api/* 响应统一走 CORS 白名单（不再是 Access-Control-Allow-Origin: *）
export default {
  async fetch(request, env, ctx) {
    return applyCors(request, env, await app.fetch(request, env, ctx));
  },
};

// Shared by all six independently published Pages projects.
function remainingSeconds(deadline) {
  return Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
}

function protection(status = 503, retryAt) {
  const text = status === 429 ? '共享上游额度已达保护上限，请稍后重试'
    : status === 409 ? '这次解析已受理，请勿重复提交'
    : '共享上游保护暂不可用，请稍后重试';
  const error = Object.assign(new Error(text), { protectedStatus: status });
  // Only daily denials use Beijing midnight. Storage failures have a short backoff.
  if (status === 503) retryAt = Date.now() + 60000;
  if (retryAt === undefined) return Object.assign(error, { retry: 60 });
  error.retryAt = retryAt;
  // Keep the existing seconds accessor for callers inspecting a caught error.
  return Object.defineProperty(error, 'retry', { get: () => remainingSeconds(retryAt) });
}

function protectionResponse(error, cooldownUntil = 0) {
  const retry = error.protectedStatus === 429 && error.retryAt !== undefined
    ? remainingSeconds(Math.max(error.retryAt, cooldownUntil)) : error.retry;
  return Response.json({ ok: false, error: error.message }, { status: error.protectedStatus,
    headers: { 'Retry-After': String(retry), 'Cache-Control': 'no-store' } });
}

function trustedNetwork(request) {
  const ip = request.headers.get('cf-connecting-ip') || '';
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(ip) && ip.split('.').every(x => String(+x) === x && +x < 256)) return ip;
  if (!ip.includes(':') || !/^[a-f\d:.]+$/i.test(ip)) throw protection();
  const canonical = new URL('http://[' + ip + ']').hostname.slice(1,-1);
  const [left,right] = canonical.split('::');
  const head = left ? left.split(':') : [], tail = right ? right.split(':') : [];
  const words = [...head, ...Array(8-head.length-tail.length).fill('0'), ...tail];
  if (words.slice(0,6).join(':') === '0:0:0:0:0:ffff') {
    const a = parseInt(words[6],16), b = parseInt(words[7],16);
    return [a >> 8,a & 255,b >> 8,b & 255].join('.');
  }
  return words.slice(0,4).join(':') + '::/64';
}

async function budgetDeadline(operation) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(protection()), 2000);
    })]);
  } finally { clearTimeout(timer); }
}

// Convert the original JSON number token before binary floating-point rounding.
// A fractional smallest unit is charged as one whole unit. Bound parsing work;
// unrepresentable or malformed receipts require reconciliation with the fuse off.
function receiptUnits(source, scale) {
  if (!source || source.length > 256 || !Number.isSafeInteger(scale) || scale <= 0) return null;
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(source);
  if (!match) return null;
  const [, integer, fraction = '', exponent = '0'] = match;
  const coefficient = BigInt(integer + fraction) * BigInt(scale);
  if (coefficient === 0n) return 0;
  const digits = coefficient.toString();
  const decimalPoint = digits.length + Number(exponent) - fraction.length;
  if (decimalPoint <= 0) return 1;
  if (decimalPoint > 16) return null;
  const whole = digits.slice(0,decimalPoint).padEnd(decimalPoint,'0');
  const units = Number(whole) + Number(/[1-9]/.test(digits.slice(decimalPoint)));
  return Number.isSafeInteger(units) ? units : null;
}

// JSON.parse has validated the document but discarded duplicate members and
// rounded numbers. Walk the original text for exactly one top-level billing key.
// Skip entire strings (including escaped quotes) at every depth.
function readCharge(body, payload, field, scale) {
  if (!payload || Array.isArray(payload) || !Object.hasOwn(payload, field) ||
      typeof payload[field] !== 'number') return null;
  let depth = 0, source;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth--;
    else if (ch === '"') {
      const start = i;
      while (++i < body.length && body[i] !== '"') {
        if (body[i] === '\\') i++;
      }
      if (depth !== 1) continue;
      let j = i + 1;
      while (/\s/.test(body[j])) j++;
      if (body[j] !== ':' || JSON.parse(body.slice(start, i + 1)) !== field) continue;
      if (source !== undefined) return null;
      j++;
      while (/\s/.test(body[j])) j++;
      const begin = j;
      while (j < body.length && /[0-9.eE+-]/.test(body[j])) j++;
      source = body.slice(begin, j);
    }
  }
  return receiptUnits(source, scale);
}

async function stopOnUncertainty(db) {
  try {
    const row = await budgetDeadline(db.prepare(
      'UPDATE rf_control SET enabled=0 WHERE id=1 RETURNING enabled'
    ).first());
    if (row?.enabled !== 0) throw protection();
  } catch {
    console.error('RedFox: shared fuse write unconfirmed, reconcile outstanding permits');
    throw protection();
  }
}

// BEGIN shared media reliability
function mediaSample(env, ctx, site, route, success, started, micros = null) {
  const time = Date.now();
  if (!env.PARSE_DB?.prepare) return;
  const ms = Math.max(0,Math.min(time-started,3600000));
  try {
    const priced = Number.isSafeInteger(micros) && micros>=0 && micros<=1000000000000;
    const job = env.PARSE_DB.prepare('INSERT INTO media_window(slot,site,route,n,ok,ms,slow,priced,micros) VALUES(?,?,?,1,?,?,?,?,?) '+
      'ON CONFLICT(slot,site,route) DO UPDATE SET n=n+1,ok=ok+excluded.ok,ms=ms+excluded.ms,slow=slow+excluded.slow,priced=priced+excluded.priced,micros=micros+excluded.micros')
      .bind(Math.floor(time/300000),site,route,+!!success,ms,+(ms>8000),+priced,priced?micros:0).run().catch(()=>{});
    ctx?.waitUntil?.(job);
  } catch { /* No retries or changes to quota on metric failure. */ }
}

async function mediaRanking(env,site,routes) {
  const original = routes.slice();
  let timer;
  try {
    const query=env.PARSE_DB.prepare('SELECT route,sum(n) n,sum(ok) ok,sum(ms) ms,sum(priced) priced,sum(micros) micros FROM media_window '+
      'WHERE slot BETWEEN ? AND ? AND site=? GROUP BY route');
    const slot=Math.floor(Date.now()/300000);
    const rows=await Promise.race([query.bind(slot-11,slot,site).all(),new Promise(resolve=>{
      timer=setTimeout(()=>resolve(null),350);
    })]);
    const scores=new Map();
    const usage=new Map((rows?.results||[]).map(r=>[r.route,r]));
    const chargeRoute={xhs_media:'rf_media',xhs_detail:'rf_detail'};
    for(const r of rows?.results || []) {
      if(r.n<5 || !routes.includes(r.route)) continue;
      // Give new routes a neutral prior. A reduced priority never removes a fallback.
      const c=usage.get(chargeRoute[r.route]) || r;
      const cost=c.priced===c.n ? Math.min(0.12, c.micros/1e6/c.n*0.015) : 0;
      scores.set(r.route,(r.ok+2)/(r.n+4)-Math.min(.2,r.ms/r.n/60000)-cost);
    }
    const score = k=>scores.get(k) ?? .5;
    const best=original.slice().sort((a,b)=>score(b)-score(a));
    return score(best[0])-score(original[0])>.12 ? best : original;
  } catch {return original;}
  finally {clearTimeout(timer);}
}

// Only call on a verification rejection BEFORE mediaTask. Never infer this
// from the HTTP status of an admission, storage or upstream failure.
function mediaUnconsumed(request, response) {
  if (request.headers.has('X-Jx-Renew')) {
    response.headers.set('X-Jx-Renew-State','unconsumed');
    response.headers.set('Cache-Control','private, no-store');
  }
  return response;
}

// Single-use recovery after a successful, fully authenticated parse. Only opaque
// digests are stored. No renewal creates a successor ticket or retries on its own.
async function mediaTask(request,env,ctx,site,input) {
  const start=Date.now(), db=env.PARSE_DB;
  const raw=request.headers.get('X-Jx-Renew');
  const renew=raw!==null;
  const ip=request.headers.get('CF-Connecting-IP');
  const enabled=db?.prepare && ip && request.headers.get('X-Jx-Task')==='1';
  const bad=()=>Response.json({ok:false,code:-1,msg:'刷新凭据已失效，请重新解析',error:'刷新凭据已失效，请重新解析'},
    {status:409,headers:{'Cache-Control':'no-store'}});
  const day=Math.floor((start+28800000)/86400000);
  async function digest(token) {
    const msg=JSON.stringify(['renew-v1',day,site,ip,new URL(request.url).origin,input,token]);
    const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(msg));
    return 'renew:'+btoa(String.fromCharCode(...new Uint8Array(bytes)));
  }
  if(renew) {
    if(!enabled || !/^[a-f0-9-]{36}$/.test(raw))return {error:bad()};
    try {
      const used=await db.prepare('DELETE FROM media_guard WHERE k=? AND exp>? RETURNING k').bind(await digest(raw),Date.now()).first();
      if(!used?.k) return {error:bad()};
    } catch {return {error:bad()};}
  }
  return {renew, async finish(response) {
    mediaSample(env,ctx,site,renew?'refreshed':'parsed',true,start);
    if (renew) {
      response.headers.set('X-Jx-Refreshed','1');
      response.headers.set('X-Jx-Server-Time',String(Date.now()));
    }
    if(!enabled || renew || !response.ok) return response;
    try {
      const id=crypto.randomUUID();
      const expiration=Math.min(Date.now()+60*60000,(day+1)*86400000-28800000);
      const key=await digest(id);
      const ticket=await db.prepare('INSERT INTO media_guard(k,exp) VALUES(?,?) RETURNING k').bind(key,expiration).first();
      const now=Date.now();
      if(ticket?.k===key && now<expiration) {
        response.headers.set('X-Jx-Server-Time',String(now));
        response.headers.set('X-Jx-Renew',id);
        response.headers.set('X-Jx-Valid-For',String(expiration-now));
        response.headers.set('Cache-Control','private, no-store');
      }
    } catch { /* Keep the completed result even if optional renewal is unavailable. */ }
    return response;
  }};
}

function mediaDeadline(ms) {
  const until=Date.now()+ms;
  return {
    get left(){return Math.max(0,until-Date.now());},
    limit(max){return Math.max(1,Math.min(max,this.left));},
    signal(prior) {
      if(!this.left)throw new DOMException('解析已超时','TimeoutError');
      const hard=AbortSignal.timeout(this.limit(30000));
      if(!prior)return hard;
      if(AbortSignal.any)return AbortSignal.any([prior,hard]);
      const control=new AbortController();
      const done=()=>{
        prior.removeEventListener('abort',done);
        hard.removeEventListener('abort',done);
        control.abort(prior.aborted?prior.reason:hard.reason);
      };
      if(prior.aborted || hard.aborted)done();
      else for(const input of [prior,hard])input.addEventListener('abort',done,{once:true});
      return control.signal;
    }
  };
}
// END shared media reliability

// Supplementary cost controls for sites without a daily upstream ledger.
// No URLs, tokens, network addresses or account keys are stored in D1.
function mediaDispatch(request, env, site, provider, ctx) {
  const db = env.PARSE_DB;
  const secret = env.REDFOX_NETWORK_SECRET || env.RAPIDAPI_KEY || env.REDFOX_API_KEY;
  async function count(kind) {
    try {
      const task = db.prepare('INSERT INTO media_quality(day,site,kind,n,ms) VALUES(?,?,?,1,0) ' +
        'ON CONFLICT(day,site,kind) DO UPDATE SET n=n+1')
        .bind(Math.floor((Date.now()+28800000)/86400000),site,kind).run().catch(() => {});
      if (ctx?.waitUntil) ctx.waitUntil(task);
      else await task;
    } catch { /* An observability failure must not replay an upstream call. */ }
  }
  async function lease(route, candidate) {
    const now = Date.now();
    let key = '';
    if (secret && provider !== 'tikwm') {
      const enc = new TextEncoder();
      const hmac = await crypto.subtle.importKey('raw',enc.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
      const input = ['media-v1',provider,route,request.headers.get('cf-connecting-ip'),candidate,request.headers.get('X-Jx-Renew') || ''];
      const digest = await crypto.subtle.sign('HMAC',hmac,enc.encode(JSON.stringify(input)));
      key = 'op:' + btoa(String.fromCharCode(...new Uint8Array(digest)));
      const row = await db.prepare('INSERT INTO media_guard(k,exp) SELECT ?,? WHERE NOT EXISTS ' +
        '(SELECT 1 FROM media_guard WHERE k=? AND exp>?) ON CONFLICT(k) DO UPDATE SET exp=excluded.exp ' +
        'WHERE media_guard.exp<=? RETURNING k').bind(key,now+30000,route,now,now).first();
      if (row?.k === key) return;
    }
    const cool = await db.prepare('SELECT exp FROM media_guard WHERE k=? AND exp>?').bind(route,now).first();
    if (cool) return { protectedStatus:429, retryAt:cool.exp, reason:'backoff' };
    if (key) return { protectedStatus:409, retryAt:now+30000, reason:'duplicate' };
  }
  return async function dispatch(url, init = {}, inspect) {
    if (site==='balance' || !db?.prepare) {
      const response = await fetch(url,init);
      if (inspect) await inspect(response,await response.clone().json().catch(()=>null));
      return response;
    }
    const path = new URL(url).pathname;
    const route = 'cool:' + site + ':' + provider + ':' + path;
    let body = init.body || new URL(url).search;
    // Ignore only our own site tag, preserving signatures and distinct fallback inputs.
    if (provider === 'redfox' && typeof init.body === 'string') {
      try { const item = JSON.parse(body); delete item.source; body = JSON.stringify(item); } catch {}
    }
    let blocked;
    try { blocked = await lease(route,body); }
    catch {
      // Older schema or unavailable extra table. Existing admission, reservation,
      // mandatory ledger and rate-limit checks are never bypassed here.
      await count('guard_error');
    }
    if (blocked) {
      await count(blocked.reason);
      const duplicate = blocked.protectedStatus === 409;
      throw Object.assign(new Error(duplicate ? '这次解析已受理，请勿重复提交' : '上游暂时限流，请稍后重试'),
        blocked,{ retry:Math.max(1,Math.ceil((blocked.retryAt-Date.now())/1000)) });
    }
    init.signal?.throwIfAborted?.();
    const began=Date.now();
    let response, cost=null, ok=false;
    const metric = provider==='redfox' ? (path.endsWith('/queryWorkDetail')?'rf_detail':'rf_media') : provider;
    try {
      [response] = await Promise.all([fetch(url,init),count(provider)]);
    } catch(e) {
      mediaSample(env,ctx,site,metric,false,began);
      throw e;
    }
    let pause = [401,402,429].includes(response.status);
    try {
      if (provider === 'redfox') {
        const text=await response.clone().text().catch(()=>null);
        let payload;
        try {payload=JSON.parse(text);} catch {}
        const field=env.REDFOX_RECEIPT_FIELD;
        if(typeof field==='string' && field && text && payload) {
          try { cost=readCharge(text,payload,field,1000000); } catch {}
        }
        if (inspect) await inspect(response,payload);
        const code=Number(payload?.code ?? 0);
        pause ||= [401,402,429,4001,3106,3107].includes(code);
        ok=response.ok && !!payload && [0,2000].includes(code);
      } else {
        if (inspect) await inspect(response);
        ok=response.ok;
      }
      return response;
    } catch (e) {
      pause ||= ['auth','balance','rate_limit'].includes(e.reason);
      throw e;
    } finally {
      mediaSample(env,ctx,site,metric,ok,began,cost);
      if (pause) {
        const seconds = Math.min(300,Math.max(60,Number(response.headers.get('retry-after')) || 0));
        try {
          await db.prepare('INSERT INTO media_guard(k,exp) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET exp=max(exp,excluded.exp)')
            .bind(route,Date.now()+seconds*1000).run();
        } catch { await count('guard_error'); }
      }
    }
  };
}

function redfoxClient(request, env, site, input, ctx, clock = mediaDeadline(32000)) {
  const dispatch = mediaDispatch(request, env, site === 'xhs' ? 'xiaohongshu' : site, 'redfox', ctx);
  const owner = crypto.randomUUID();
  const seen = new Set();
  let ordinal = 0;
  let stopped;
  return async function guardedFetch(url, init) {
    if (stopped) throw stopped;
    try {
      return await attemptFetch(url, init);
    } catch (e) {
      if (e.protectedStatus) stopped = e;
      throw e;
    }
  };

  function checkUpstream(http, payload, receivedAt) {
    const code = /^\d{1,6}$/.test(String(payload?.code)) ? Number(payload.code) : null;
    const message = String(payload?.msg || payload?.message || '');
    let reason;
    if (http === 429 || code === 429 || /限流|too many requests/i.test(message)) reason = 'rate_limit';
    else if ([401,403].includes(http) || [401,403,4001,3106,3107].includes(code)) reason = 'auth';
    else if (http === 402 || code === 402 || /余额不足|欠费|insufficient|balance/i.test(message)) reason = 'balance';
    if (reason) {
      const error = reason === 'rate_limit' ? protection(429, receivedAt + 60000) : protection(502);
      error.message = {rate_limit:'上游解析服务暂时限流，请稍后重试',auth:'上游凭证验证失败，请联系站长',balance:'上游账户暂不可用，请联系站长'}[reason];
      throw Object.assign(error, { reason, http, code });
    }
  }

  async function attemptFetch(url, init = {}) {
    const path = new URL(url).pathname;
    if (new URL(url).origin !== 'https://redfox.hk') throw protection();
    if (init.signal?.aborted) throw Object.assign(protection(502), { message: '上游解析请求已超时，请重试' });
    // Shared spending limits are opt-in. Existing bindings alone must never
    // block a site when the ledger is closed or lacks a daily allocation.
    if (env.REDFOX_SHARED_BUDGET !== '1') {
      const candidate = path + '\n' + (init.body || '');
      if (seen.has(candidate)) throw new Error('重复候选链接');
      seen.add(candidate);
      try {
        return await dispatch(url, { ...init, signal:clock.signal(init.signal), redirect: 'manual' }, async (response,payload) => {
          const receivedAt = Date.now();
          checkUpstream(response.status, payload, receivedAt);
        });
      } catch (error) {
        if (error.protectedStatus) throw error;
        throw Object.assign(protection(502), { message: '上游解析服务暂不可用，请稍后重试' });
      }
    }
    let day, requestId, attempt, receipt;
    const db = env.REDFOX_BUDGET_DB;
    try {
      const secret = env.REDFOX_NETWORK_SECRET;
      if (!secret || !db) throw protection();
      const enc = new TextEncoder();
      const key = await crypto.subtle.importKey('raw', enc.encode(secret), {name:'HMAC',hash:'SHA-256'}, false, ['sign']);
      async function digest(value) {
        const bytes = await crypto.subtle.sign('HMAC',key,enc.encode(value));
        return Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2,'0')).join('');
      }
      const network = await digest(trustedNetwork(request));
      // Legacy callers without an explicit identity share one operation per input/day.
      const identity = request.headers.get('Idempotency-Key') ||
        'legacy:' + new Date(Date.now()+28800000).toISOString().slice(0,10) + ':' + input;
      requestId = await digest(JSON.stringify([site,network,identity]));
      const candidate = await digest(path + '\n' + (init.body || ''));
      if (seen.has(candidate)) throw new Error('重复候选链接');
      seen.add(candidate);
      const now = Date.now(), local = now + 28800000;
      day = new Date(local).toISOString().slice(0,10);
      const resetAt = now + 86400000 - (local % 86400000);
      // One SQLite write arbitrates both caps, request ownership and candidate uniqueness.
      const row = await budgetDeadline(db.prepare(`
        INSERT INTO rf_attempt(request_id,owner,ordinal,candidate,day,network,site,path,estimated)
        SELECT ?,?,?,?,?,?,?,p.path,p.points FROM rf_day d JOIN rf_price p ON p.path=?
        WHERE d.day=? AND d.enabled=1 AND EXISTS (SELECT 1 FROM rf_control WHERE id=1 AND enabled=1)
          AND (p.points > 0 OR p.path='/story/web/points/api-key/balance')
          AND (p.receipt_field IS NULL OR (length(trim(p.receipt_field)) > 0
               AND p.receipt_scale <= 9007199254740991))
          AND (SELECT COUNT(*) FROM rf_attempt WHERE day=d.day AND network=?) < d.network_limit
          AND (SELECT COALESCE(SUM(MAX(estimated,COALESCE(actual,0))),0) FROM rf_attempt WHERE day=d.day)
              + p.points <= MIN(d.daily_points,d.opening_points-d.reserve)
          AND (?=0 OR EXISTS(SELECT 1 FROM rf_attempt WHERE request_id=? AND owner=? AND ordinal=0))
        ON CONFLICT DO NOTHING RETURNING ordinal,
          (SELECT receipt_field FROM rf_price WHERE path=rf_attempt.path) AS field,
          (SELECT receipt_scale FROM rf_price WHERE path=rf_attempt.path) AS scale
      `).bind(requestId,owner,ordinal,candidate,day,network,site,path,day,network,ordinal,requestId,owner).first());
      if (!row) {
        const previous = await budgetDeadline(db.prepare('SELECT owner FROM rf_attempt WHERE request_id=? AND ordinal=0').bind(requestId).first());
        if (previous && previous.owner !== owner) throw protection(409);
        // The production partial unique index rejects overlapping permits at
        // INSERT. This read only selects Retry-After and never authorizes a send.
        const busy = await budgetDeadline(db.prepare(
          'SELECT 1 AS pending FROM rf_attempt WHERE upstream_http IS NULL AND actual IS NULL LIMIT 1'
        ).first());
        throw protection(429, busy ? Date.now() + 60000 : resetAt);
      }
      receipt = row;
      attempt = ordinal++;
      const expired = new Date(Date.now()+28800000).toISOString().slice(0,10) !== day;
      if (expired || init.signal?.aborted) {
        // This owner knows fetch never started. Preserve legacy estimate-only
        // accounting across midnight, without leaving a pending dispatch lock.
        const cancel = expired && receipt.field == null
          ? 'UPDATE rf_attempt SET actual=0'
          : 'DELETE FROM rf_attempt';
        await budgetDeadline(db.prepare(
          cancel + ' WHERE request_id=? AND ordinal=? AND owner=? ' +
          'AND upstream_http IS NULL AND actual IS NULL RETURNING ordinal'
        ).bind(requestId,attempt,owner).first());
        throw expired ? protection(429, resetAt) : protection(502);
      }
    } catch (error) {
      if (error.protectedStatus || error.message === '重复候选链接') throw error;
      throw protection();
    }
    // Ambiguous sends are never refunded or dispatched again by this owner.
    try {
      let response, body, receivedAt;
      const required = receipt.field != null;
      try {
        response = await fetch(url, { ...init, redirect:'manual' });
        receivedAt = Date.now();
        body = await response.clone().text();
      } catch {
        if (required) await stopOnUncertainty(db);
        throw protection(502);
      }
      const http = response.status;
      let payload, actual = null;
      try {
        payload = JSON.parse(body);
        if (required) actual = readCharge(body, payload, receipt.field, receipt.scale);
      } catch { /* A required receipt remains unknown, including HTML and truncated JSON. */ }
      try {
        const confirmation = db.prepare(
          'UPDATE rf_attempt SET upstream_http=?, actual=? WHERE request_id=? AND ordinal=? AND owner=? ' +
          'AND upstream_http IS NULL AND actual IS NULL RETURNING ordinal'
        ).bind(http,actual,requestId,attempt,owner);
        if (required && actual === null) {
          const [recorded, stopped] = await budgetDeadline(db.batch([
            confirmation, db.prepare('UPDATE rf_control SET enabled=0 WHERE id=1 RETURNING enabled')
          ]));
          if (!recorded.results?.length || stopped.results?.[0]?.enabled !== 0) throw protection();
        } else if (!await budgetDeadline(confirmation.first())) {
          throw protection();
        }
      } catch {
        // Confirmation may have committed. Never replay it or refund the permit.
        if (required) await stopOnUncertainty(db);
        throw protection();
      }
      checkUpstream(http, payload, receivedAt);
      return response;
    } catch (e) { throw e.protectedStatus ? e : protection(502); }
  }
}

// Use a separate daily counter for outstanding local success slots. A crashed
// invocation conservatively occupies a slot for this quota day only.
async function holdSuccess(db, key, limit) {
  const hold = 'rf_hold:' + key;
  try {
    const row = await budgetDeadline(db.prepare(`
      INSERT INTO rate_counter(k,n,last,exp)
      SELECT ?,1,0,exp FROM rate_counter WHERE k=? AND n < ?
      ON CONFLICT(k) DO UPDATE SET n=n+1
      WHERE n+(SELECT n FROM rate_counter WHERE k=?) < ? RETURNING n
    `).bind(hold,key,limit,key,limit).first());
    if (!row) return protectionResponse(Object.assign(protection(429), {message:'本站今日成功次数已用完或已预留，请稍后重试'}));
    return null;
  } catch { return protectionResponse(Object.assign(protection(), {message:'本站次数查询暂不可用，请稍后重试'})); }
}

async function releaseSuccess(db,key) {
  try {
    await budgetDeadline(db.prepare('UPDATE rate_counter SET n=n-1 WHERE k=? AND n>0 RETURNING n')
      .bind('rf_hold:' + key).first());
  } catch { /* Keep the slot on uncertain completion. */ }
}

async function withSuccessSlot(db,key,limit,parse,cooldownUntil = 0) {
  const denied = await holdSuccess(db,key,limit);
  if (denied) return denied;
  let failure;
  let uncertain = false;
  try {
    const result = await parse();
    uncertain = result instanceof Response && result.status === 503;
    return result;
  } catch (error) {
    if (!error.protectedStatus) throw error;
    failure = error;
  } finally {
    if (!uncertain) await releaseSuccess(db,key);
  }
  // The release itself can take time. Only form Retry-After once it has settled.
  return protectionResponse(failure, cooldownUntil);
}
