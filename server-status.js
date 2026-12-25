// One /status snapshot drives the card and the queue. The closed panel keeps
// the latest data in memory and renders it on demand, without layout reads.
(function () {
  const $ = id => document.getElementById(id);
  const card = $('srvCard'), badge = $('queueBadge'), toggle = $('srvToggle');
  if (!card && !badge) return;
  const finite = Number.isFinite;
  const gb = bytes => (bytes / 1073741824).toFixed(bytes >= 10737418240 ? 0 : 1);
  const now = () => window.performance ? performance.now() : Date.now();
  const intervalMs = 20000, pingMs = 60000;
  let timer, busy = false, open = false, current, ping = null, lastPingAt = -Infinity;

  function setText(id, value) {
    const node = $(id);
    if (node && node.textContent !== value) node.textContent = value;
  }
  function show(id, on) {
    $(id).style.display = on ? '' : 'none';
  }
  function latency(id, value) {
    const level = !finite(value) ? 'na' : value < 150 ? 'ok' : value < 400 ? 'mid' : 'high';
    const text = finite(value) ? Math.round(value) + 'ms' : '-';
    setText(id, text);
    $(id).setAttribute('data-level', level);
    if (open) {
      setText(id + '2', text);
      $(id + '2').parentNode?.setAttribute('data-level', level);
    }
  }
  function classify(s) {
    if (s?.ok !== true || typeof s.online !== 'boolean') return ['na', '状态未知', '暂时无法获取服务器状态'];
    if (!s.online) return s.error === '未配置合并服务'
      ? ['na', '合并服务未配置', s.error] : ['off', '离线', s.error || '服务器暂时不可达'];
    if (s.authFailed) return ['warn', '在线 · 状态鉴权失败', '服务器在线，但状态接口口令不匹配'];
    if (s.degraded) return ['warn', '在线 · 异常', s.error || '服务器在线，但状态接口出错'];
    if (s.statusSupported === false) return ['na', '在线 · 无详情', '服务器暂未提供详细状态'];
    const { mem, cpu, disk, jobs } = s;
    if (cpu?.percent >= 85 || mem?.percent >= 85 || disk?.percent >= 90) return ['warn', '在线 · 高负载'];
    if (jobs?.queued > 0) return ['warn', '在线 · 排队中'];
    return [cpu?.percent, mem?.percent, disk?.percent, jobs?.queued].every(finite)
      ? ['on', '在线 · 正常'] : ['na', '在线 · 数据不全'];
  }
  function metric(id, values) {
    const { percent, used, total, load1, cores } = values || {};
    const bar = $(id + 'Bar');
    bar.style.width = (finite(percent) ? Math.max(0, Math.min(100, percent)) : 0) + '%';
    bar.closest?.('.srv-cell')?.setAttribute('data-level',
      !finite(percent) ? 'na' : percent >= 85 ? 'high' : percent >= 70 ? 'mid' : 'ok');
    if (!finite(percent)) { setText(id, '-'); return; }
    let detail = '';
    if (finite(used) && finite(total)) detail = gb(used) + '/' + gb(total) + ' GB';
    else if (finite(load1) && finite(cores)) detail = load1.toFixed(2) + '/' + cores + '核';
    const label = '<b>' + Math.round(percent) + '%</b>' + detail;
    if ($(id).innerHTML !== label) $(id).innerHTML = label;
  }
  function render() {
    const s = current;
    const jobs = s?.ok && s.online ? s.jobs : null;
    if (badge) {
      const known = finite(jobs?.running) && finite(jobs?.queued);
      const max = s?.max_concurrent;
      const capacity = finite(max) && max > 0 ? '/' + max : '';
      setText('queueBadge', known ? '当前处理中 ' + jobs.running + capacity + ' · 排队 ' + jobs.queued : '队列状态未知');
      badge.classList.toggle('is-unknown', !known);
    }
    if (!card) return;
    const [level, text, note] = classify(s);
    if ($('srvOnline').textContent !== text) {
      $('srvDot').className = 'srv-dot ' + level;
      $('srvOnline').className = 'srv-state' + (level === 'warn' ? ' warn' : '');
      $('srvLine').className = 'srv-line' + (level === 'warn' || level === 'na' ? ' long' : '');
      setText('srvOnline', text);
    }
    latency('srvLat', s?.ok && s.online ? s.latencyMs : null);
    latency('srvPing', ping);
    if (!open) return;
    const time = finite(s?.checkedAt) && new Date(s.checkedAt);
    const checked = !!time && finite(time.getTime());
    show('srvChecked', checked);
    setText('srvChecked', checked ? '最近检测（本地时间） ' + time.toLocaleTimeString('zh-CN', {hour12:false}) : '');
    show('srvBars', !note);
    show('srvNote', !!note);
    setText('srvNote', note || '');
    show('srvJobs', !note && (finite(jobs?.running) || finite(jobs?.queued)));
    setText('srvRun', finite(jobs?.running) ? String(jobs.running) : '-');
    setText('srvQueue', finite(jobs?.queued) ? String(jobs.queued) : '-');
    metric('srvMem', note ? {} : s.mem);
    metric('srvCpu', note ? {} : s.cpu);
    metric('srvDisk', note ? {} : s.disk);
  }
  if (toggle) toggle.onclick = function () {
    open = !open;
    show('srvDetail', open);
    toggle.textContent = open ? '收起' : '详情';
    toggle.setAttribute('aria-expanded', String(open));
    card.classList.toggle('is-open', open);
    if (open && current !== undefined) render();
  };

  async function getJson(path) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(path, {cache:'no-store', credentials:'same-origin', signal:controller.signal});
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return await response.json();
    } finally { clearTimeout(timeout); }
  }
  async function measurePing() {
    if (!card || Date.now() - lastPingAt < pingMs) return;
    lastPingAt = Date.now();
    const start = now();
    try {
      await getJson('/api/ping');
      ping = now() - start;
    } catch { ping = null; }
    if (!document.hidden) latency('srvPing', ping);
  }
  async function refresh() {
    if (busy || document.hidden) return;
    busy = true;
    try {
      await Promise.all([
        measurePing(),
        getJson('/api/server-status').catch(() => null).then(value => {
          current = value;
          if (!document.hidden) render();
        })
      ]);
    } finally { busy = false; }
  }
  function visibility() {
    if (document.hidden) {
      clearInterval(timer);
      timer = null;
    } else if (!timer) {
      refresh();
      timer = setInterval(refresh, intervalMs);
    }
  }
  document.addEventListener('visibilitychange', visibility);
  visibility();
})();
