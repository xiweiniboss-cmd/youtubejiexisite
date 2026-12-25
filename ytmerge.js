// 浏览器内合并：画面始终 -c copy；音频是 AAC 就 copy，不是（Opus/Vorbis 等）就只把音频转成 AAC。
// iPhone 相册不认 MP4 里的 Opus，只转音频很快（3 分钟歌大约几秒）。
window.YTMerge = (function(){
  const FF_BASE = window.YT_FF_BASE || '/ffmpeg/';
  const CDNS = window.YT_FF_CDNS || ['https://cdn.jsdelivr.net/npm/', 'https://unpkg.com/'];

  async function blobURL(url, type, signal, onProg){
    const res = await fetch(url, {signal});
    if (!res.ok || !res.body) throw new Error('合并组件下载失败（HTTP ' + res.status + '）');
    const total = +res.headers.get('Content-Length') || 0;
    let got = 0, next = 0;
    const parts = [], rd = res.body.getReader();
    try {
      for (;;) {
        const {value,done} = await rd.read();
        if (done) break;
        parts.push(value);
        got += value.byteLength;
        if (onProg && (Date.now() >= next || got === total)) {
          next = Date.now() + 100;
          onProg(got, total);
        }
      }
      return URL.createObjectURL(new Blob(parts, {type}));
    } finally { rd.releaseLock(); }
  }

  async function getFF(onStage, signal){
    onStage?.('加载合并组件…');
    const { FFmpeg, CORE_VERSION } = await import(FF_BASE + 'index.js');
    let lastErr;
    for (const cdn of CDNS) {
      if (signal.aborted) throw new Error('合并已取消');
      const base = cdn + '@ffmpeg/core@' + CORE_VERSION + '/dist/esm/';
      const ff = new FFmpeg();
      let coreURL, wasmURL;
      const controller = new AbortController();
      const cancel = () => controller.abort();
      const timer = setTimeout(cancel, 120000);
      signal.addEventListener('abort', cancel, {once:true});
      try {
        coreURL = await blobURL(base + 'ffmpeg-core.js', 'text/javascript', controller.signal);
        wasmURL = await blobURL(base + 'ffmpeg-core.wasm', 'application/wasm', controller.signal, (g, t) => {
          onStage?.('下载合并组件 ' + (t ? Math.round(g / t * 100) + '%' : (g / 1048576).toFixed(1) + 'MB') + '（约 31MB）');
        });
        if (controller.signal.aborted) throw new Error('合并组件加载超时');
        await ff.load({coreURL, wasmURL}, {signal:controller.signal});
        return ff;
      } catch (e) {
        ff.terminate();
        lastErr = e;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        // LOAD resolves after the module and WASM binary have been consumed.
        if (coreURL) URL.revokeObjectURL(coreURL);
        if (wasmURL) URL.revokeObjectURL(wasmURL);
      }
    }
    throw lastErr || new Error('合并组件加载失败');
  }
  // 看文件头判断音频是不是 AAC：调用方传进来的 type 不可信（YTFetch 一律标 audio/mp4）。
  // WebM/Matroska（EBML 头）、Ogg、或 MP4 里出现 Opus/fLaC/ac-3/ec-3 样本描述，都当非 AAC。
  async function sniffAudio(blob){
    var head = new Uint8Array(await blob.slice(0, 256 * 1024).arrayBuffer());
    if (head[0] === 0x1A && head[1] === 0x45 && head[2] === 0xDF && head[3] === 0xA3) return { ext: 'webm', aac: false };
    if (head[0] === 0x4F && head[1] === 0x67 && head[2] === 0x67 && head[3] === 0x53) return { ext: 'ogg', aac: false };
    const txt = new TextDecoder('latin1').decode(head);
    if (/Opus|fLaC|ac-3|ec-3/.test(txt)) return { ext: 'm4a', aac: false };
    return { ext: 'm4a', aac: true };
  }
  async function sniffVideoExt(blob){
    var head = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
    return (head[0] === 0x1A && head[1] === 0x45 && head[2] === 0xDF && head[3] === 0xA3) ? 'webm' : 'mp4';
  }
  // WORKERFS reads directly from the input Blobs. Older cores without it
  // receive transferred arrays one at a time instead of two upfront copies.
  async function inputFiles(ff, tracks){
    await ff.createDir('/input');
    const mounted = await ff.mount('WORKERFS', {blobs:tracks}, '/input');
    if (mounted) return tracks.map(track => '/input/' + track.name);
    for (const track of tracks) {
      await ff.writeFile(track.name, new Uint8Array(await track.data.arrayBuffer()));
    }
    return tracks.map(track => track.name);
  }

  async function merge(video, audio, onStage){
    const controller = new AbortController();
    let ff, data;
    const cancel = () => { controller.abort(); ff?.terminate(); };
    window.addEventListener('pagehide', cancel, {once:true});
    const prog = e => onStage?.('正在合并音视频… ' + Math.max(0, Math.min(100, Math.round(e.progress * 100))) + '%');
    try {
      const [ai, vExt] = await Promise.all([sniffAudio(audio), sniffVideoExt(video)]);
      ff = await getFF(onStage, controller.signal);
      if (controller.signal.aborted) throw new Error('合并已取消');
      onStage?.(ai.aac ? '正在合并音视频…' : '正在合并音视频（声音转成 AAC）…');
      ff.on('progress', prog);
      const [v, a] = await inputFiles(ff, [
        {name:'v.' + vExt, data:video},
        {name:'a.' + ai.ext, data:audio}
      ]);
      const aArgs = ai.aac ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '160k', '-ac', '2'];
      const code = await ff.exec(['-i', v, '-i', a, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy',
        ...aArgs, '-movflags', '+faststart', 'out.mp4'], 600000);
      if (code !== 0) throw new Error('合并失败（ffmpeg ' + code + '）');
      data = await ff.readFile('out.mp4');
    } finally {
      window.removeEventListener('pagehide', cancel);
      if (ff) {
        ff.off('progress', prog);
        ff.terminate(); // frees the mount, MEMFS, and WASM heap also on errors
      }
    }
    return new Blob([data], {type:'video/mp4'});
  }
  return { merge: merge };
})();

// 可暂停的内存分段下载：仅当前页面有效；已收字节保留，暂停会中断所有活动请求。
// 不把忽略 Range 的 200 或变化的表示拼接到旧文件上。
window.YTFetch = (function(){
  var CH = 8 * 1024 * 1024, PAR = 3;
  function error(message, code){ var e = new Error(message); if(code) e.code = code; return e; }
  function createControl(options){
    options = options || {};
    var revision=0, resumable=true, rejectCancelled;
    var cancelled=new Promise(function(_,reject){ rejectCancelled=reject; });
    cancelled.catch(function(){});
    var state = 'running', reason = null, active = new Set(), readers = new Set(), waiters = [], resuming = false;
    function emit(message){ if(options.onState) options.onState(state, message || ''); }
    function wake(){ var ws=waiters.splice(0); ws.forEach(function(w){ w(); }); }
    function abort(){ active.forEach(function(c){ c.abort(); }); readers.forEach(function(r){ r.cancel().catch(function(){}); }); }
    var control = {
      get state(){ return state; },
      get reason(){ return reason; },
      get revision(){ return revision; },
      get resumable(){ return resumable; },
      noResume: function(message){ resumable=false; if(options.onCapability) options.onCapability(message); },
      pause: function(message){ if(state !== 'running') return; state='paused'; revision++; abort(); emit(message); },
      resume: async function(){
        if(state !== 'paused' || resuming) return;
        resuming=true; state='verifying'; emit();
        try {
          if(options.beforeResume) await control.guard(options.beforeResume());
          if(state !== 'verifying') return;
          state='running'; emit(); wake();
        } catch(e){ if(state === 'verifying'){ state='paused'; emit(e.message || '请完成验证后再点继续'); } }
        finally { resuming=false; }
      },
      expired: function(e){ if(options.onHumanExpired) options.onHumanExpired(e); control.pause('验证已过期，请完成验证后点继续'); },
      guard: function(promise){ return Promise.race([promise,cancelled]); },
      cancel: function(){ control.fail(error('下载已取消', 'DOWNLOAD_CANCELLED')); },
      fail: function(e){ if(state==='done' || state==='failed') return; reason=e; state='failed'; rejectCancelled(e); abort(); wake(); emit(e.message); },
      finish: function(){ if(state==='failed') return; state='done'; wake(); emit(); },
      ready: async function(){
        while(state==='paused' || state==='verifying') await new Promise(function(resolve){ waiters.push(resolve); });
        if(reason) throw reason;
        if(state==='done') throw error('下载已经结束');
      },
      add: function(c){ active.add(c); if(state!=='running') c.abort(); },
      remove: function(c){ active.delete(c); },
      reader: function(r){ readers.add(r); if(state!=='running') r.cancel().catch(function(){}); },
      unreader: function(r){ readers.delete(r); }
    };
    return control;
  }
  function proxyFor(u, ua, spec){
    if (spec && spec.v && spec.itag) {
      var q = '/api/ytdl?v=' + encodeURIComponent(spec.v) + '&itag=' + encodeURIComponent(spec.itag);
      if (spec.client || ua) q += '&client=' + encodeURIComponent(spec.client || ua);
      q += '&filename=part.bin';
      if (ua) q += '&ua=' + encodeURIComponent(ua);
      if (u) q += '&url=' + encodeURIComponent(u);
      return q;
    }
    return '/api/ytdl?url=' + encodeURIComponent(u) + '&filename=part.bin' + (ua ? '&ua=' + encodeURIComponent(ua) : '');
  }
  async function responseError(res){
    var msg='HTTP '+res.status, code=res.status===416 ? 'RANGE_NOT_SATISFIABLE' : '';
    try { var j=JSON.parse(await res.text()); if(j.error) msg=String(j.error); if(j.code) code=String(j.code); } catch(e){}
    const e=error(msg,code);
    if([401,403,410].includes(res.status) && !/^HUMAN_/.test(code)) {
      e.mediaExpired=true;
      if(!e.code)e.code='MEDIA_EXPIRED';
    }
    return e;
  }
  function validator(res){
    var tag=res.headers.get('ETag');
    if(tag && tag.length<=512 && /^"[\x21\x23-\x7e]+"$/.test(tag)) return {name:'ETag',value:tag};
    var date=res.headers.get('Last-Modified');
    return date && date.length<=64 && Number.isFinite(Date.parse(date)) ? {name:'Last-Modified',value:date} : null;
  }
  function measure(kind, ms) {
    try { window.JxVideoSave?.report?.(kind, ms); } catch {}
  }
  // An audio/video pair has two independent transfers and one final save.
  async function getProxy(proxyUrl, type, onProg, control){
    var started=Date.now();
    var notify=control?.notifyDownload || window.JxParseFetch?.download?.();
    try {
      var blob=await readStream(proxyUrl,type,onProg,control);
      measure('ready',Date.now()-started);
      return blob;
    } catch(e){
      var cancelled=e?.code==='DOWNLOAD_CANCELLED';
      if(!cancelled) {
        if(notify) notify(e.mediaExpired ? 'expired' : 'failed');
        else window.JxParseFetch?.invalidate?.(!!e.mediaExpired);
      }
      measure(cancelled ? 'cancel' : 'failed',Date.now()-started);
      throw e;
    }
  }
  async function readStream(proxyUrl, type, onProg, control){
    control=control || createControl(); onProg=onProg || function(){};
    var got=0, total=null, identity=null, known=false, ranged=false, slots=[];
    // 先验证响应范围和文件标识，再用空闲并发槽预取后续分段。
    var allowParallel;
    var prefixReady = new Promise(function(resolve){ allowParallel = resolve; });
    var nextReport=0, reported=-1, reportedTotal=-1;
    function progress(){
      if (got===reported && total===reportedTotal) return;
      // Coalesce chunks, while preserving milestones on fast transfers.
      if (got!==total && Date.now()<nextReport && (!total || got-reported<total/20)) return;
      nextReport=Date.now()+80; reported=got; reportedTotal=total;
      onProg(got,total || 0);
    }
    function watchdog(controller){
      var timer, next=0, expired=false;
      function arm(){
        if(Date.now()<next) return;
        next=Date.now()+500;
        clearTimeout(timer);
        timer=setTimeout(function(){ expired=true; controller.abort(); },45000);
      }
      arm();
      return {arm:arm, stop:function(){ clearTimeout(timer); }, get expired(){return expired;}};
    }
    function pack(job){
      if (!job.chunks.length) return;
      (job.blobs ||= []).push(new Blob(job.chunks));
      job.chunks.length=0;
      job.packed=job.bytes;
    }
    async function part(job){
      var failures=0, single=false;
      while(job.end===null || job.start+job.bytes<=job.end){
        await control.ready();
        var offset=job.start+job.bytes;
        if(known && (job.bytes>0 || (control.revision>0 && got>0)) && !identity) throw error('上游未提供文件校验信息，无法安全续传，请取消后重新下载', 'RESUME_UNSAFE');
        var controller=new AbortController(), reader=null, res=null;
        control.add(controller);
        var idle=watchdog(controller);
        try {
          var headers={Range:'bytes='+offset+'-'+(job.end===null?'':job.end)};
          if(identity) headers['If-Range']=identity.value;
          if (job.bytes > 0) measure('retry',0);
          res=await fetch(proxyUrl,{headers:headers,signal:controller.signal,credentials:'same-origin'});
          if(!res.ok) throw await responseError(res);
          var cr=(res.headers.get('Content-Range') || '').match(/^bytes (\d+)-(\d+)\/(\d+)$/);
          var v=validator(res);
          var length=res.headers.get('Content-Length');
          if(/^(?:text\/|application\/(?:json|xml|xhtml))/i.test(res.headers.get('Content-Type') || ''))
            throw error('下载源没有返回媒体文件','RANGE_INVALID');
          if(length!==null && (!/^\d+$/.test(length) || !Number.isSafeInteger(+length) || +length<=0))
            throw error('文件长度无效','RANGE_INVALID');
          if(res.status===206){
            if(!cr || ![+cr[1],+cr[2],+cr[3]].every(Number.isSafeInteger) || +cr[1]!==offset || +cr[2]<offset || +cr[2]>=+cr[3] || (job.end!==null && +cr[2]>job.end)) throw error('下载分段范围不一致，已停止以防文件损坏','RANGE_INVALID');
            if(known && total!==+cr[3]) throw error('下载文件已变化，请取消后重新下载','FILE_CHANGED');
            if(!known){
              if(single && total!==+cr[3]) throw error('文件长度已变化','FILE_CHANGED');
              total=+cr[3];
              if(total>CH*512) throw error('文件超过单任务分段上限','DOWNLOAD_TOO_LARGE');
              // 没有版本标识时，丢弃首段，再用一个响应获取全文件，避免拼接不同版本。
              if(!v && !single && job.end+1<total){
                single=true;
                job.end=total-1;
                continue;
              }
              job.end=Math.min(job.end,total-1);
              ranged=!single;
            }
            if(+cr[2]!==job.end || (length!==null && +length!==job.end-offset+1))
              throw error('下载分段不完整，已停止以防文件损坏','RANGE_INVALID');
          } else if(res.status===200 && offset===0 && !known && !res.headers.has('Content-Range')){
            total=Number(length) || null;
            if(total>CH*512) throw error('文件超过单任务分段上限','DOWNLOAD_TOO_LARGE');
            ranged=false; job.end=total===null ? null : total-1;
          } else { throw error('服务器未按断点返回文件，无法安全续传，请取消后重新下载','RANGE_UNSUPPORTED'); }
          if(known && identity && res.headers.get(identity.name)!==identity.value) throw error('下载文件校验已变化，请取消后重新下载','FILE_CHANGED');
          if(!known){ identity=v; known=true; if(!identity || !ranged) control.noResume('此下载源未提供安全续传所需的范围或校验信息，只能下载完成或取消。'); if(!type) type=res.headers.get('Content-Type') || 'video/mp4'; }
          progress();
          reader=res.body && res.body.getReader ? res.body.getReader() : null;
          if(!reader) throw error('浏览器不支持流式下载');
          control.reader(reader);
          for(;;){
            var r=await reader.read();
            if(controller.signal.aborted || control.state!=='running') throw error('已暂停','PAUSED');
            if(r.done) break;
            var n=r.value.byteLength;
            if(!n) continue;
            idle.arm();
            if(got+n>CH*512) throw error('文件超过单任务分段上限','DOWNLOAD_TOO_LARGE');
            if(job.end!==null && job.start+job.bytes+n>job.end+1) throw error('下载分段长度错误','RANGE_INVALID');
            job.chunks.push(r.value); job.bytes+=n; got+=n; progress();
            // Bound retained JS array buffers on long one-shot downloads too.
            if (job.bytes - (job.packed || 0) >= CH) pack(job);
            if (allowParallel && job.start === 0 && identity && ranged && total > CH &&
                job.bytes >= 256 * 1024 && +cr[2] === job.end) {
              allowParallel();
              allowParallel = null;
            }
          }
          if(job.end===null){ if(!job.bytes) throw error('下载为空','RANGE_INVALID'); job.end=job.start+job.bytes-1; total=job.bytes; progress(); return; }
          if(job.start+job.bytes!==job.end+1) throw error('下载连接提前结束');
          return;
        } catch(e){
          if(control.reason) throw control.reason;
          if(control.state==='paused' || control.state==='verifying' || (controller.signal.aborted && !idle.expired)) continue;
          if(idle.expired) e=error('连接长时间没有响应，请检查网络');
          if(job.end!==null && job.start+job.bytes>job.end) throw e;
          if(/^HUMAN_/.test(e.code || '')){ control.expired(e); continue; }
          if(e.code || ++failures>=3) throw e;
        } finally {
          idle.stop();
          if(reader){ control.unreader(reader); try{ await reader.cancel(); }catch(e){} try{ reader.releaseLock(); }catch(e){} }
          else if(res && res.body){ try{ await res.body.cancel(); }catch(e){} }
          controller.abort(); control.remove(controller);
        }
      }
    }
    try {
      var first={start:0,end:CH-1,bytes:0,chunks:[]}; slots.push(first);
      var firstDone = part(first);
      await Promise.race([firstDone, prefixReady]);
      if(ranged && total>CH){
        var jobs=[];
        for(var start=CH;start<total;start+=CH){ var j={start:start,end:Math.min(total,start+CH)-1,bytes:0,chunks:[]}; slots.push(j); jobs.push(j); }
        async function worker(){ while(jobs.length){ var job=jobs.shift(); await part(job); } }
        // 首段占用一个槽位，完成后继续处理队列。合并前须等待所有分段。
        var ws = [firstDone.then(worker)];
        const net=window.navigator?.connection;
        const concurrency=net?.saveData || ['slow-2g','2g','3g'].includes(net?.effectiveType) ||
          (net?.downlink>0 && net.downlink<2) ? 1 : PAR;
        for (var i=1; i<concurrency && jobs.length; i++) ws.push(worker());
        await Promise.all(ws);
      }
      var flat=[];
      for (const job of slots) {
        pack(job);
        flat.push(...job.blobs);
        job.blobs=[];
      }
      if(total!==null && got!==total) throw error('下载文件长度不完整','RANGE_INVALID');
      return new Blob(flat,{type:type || 'video/mp4'});
    } catch(e){ control.fail(e); slots.forEach(function(j){ j.chunks=[]; j.blobs=[]; }); throw e; }
  }
  async function get(u,type,onProg,ua,spec,control){ return getProxy(proxyFor(u,ua || '',spec || null),type,onProg,control); }
  return {get:get,getProxy:getProxy,createControl:createControl};
})();
