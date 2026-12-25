import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { page, flush, response } from './helpers/save-fixture.mjs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
function section(start, end) {
  const a = html.indexOf(start), b = html.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return html.slice(a,b);
}

// Fetch promises deliberately ignore abort so that a response already in transit
// can still arrive after a new task owns the UI.
function setup() {
  const p = page(), c = p.context, intervals = new Map(), storage = new Map();
  const reports = [], calls = [], downloads = [];
  let now = 1000000, id = 0, token = 'A-token', resets = 0;
  Object.assign(c, {
    $:p.get, dlHint:p.get('dlHint'), resetParseBtn(){}, showError:assert.fail,
    Date:class extends Date { constructor(){super(now);} static now(){return now;} },
    setInterval(fn,ms){ assert.equal(ms,10000); intervals.set(++id,fn); return id; },
    clearInterval(key){ intervals.delete(key); },
    localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)},
    ensureHumanPass:async()=>{},tsParseWidgetId:1,
    tsNeedMsg:()=> 'need verification', humanMsg:e=>e.code,
    turnstile:{getResponse:()=>token,reset(){resets++;token='';}},
    fetch(url,init={}) {
      const call = Promise.withResolvers();
      calls.push({...call,url,init});
      return call.promise;
    }
  });
  c.window.YTFetch = {
    createControl(options) {
      return {guard:x=>x,finish(){},cancel(){},fail(){},options};
    },
    getProxy(url,type,progress,control) {
      const pending = Promise.withResolvers();
      downloads.push({...pending,url,progress,control});
      return pending.promise;
    }
  };
  runInNewContext(section('  function readProxyError(', '  function formatDlError(') +
    section('  var activeDownload = null;', '  function downloadResource(') +
    section('  var TS_PASS_MS', '  var _humanPassPending') +
    section('  var mergeBtn = ', '  mergeBtn.onclick = '),c);
  const btn=p.get('merge1080Btn'), status=p.get('merge1080Status');
  return {...p,c,btn,status,reports,calls,downloads,intervals,
    get resets(){return resets;},setToken(t){token=t;},
    async start(label) {
      c.startServerMerge('https://youtu.be/'+label,'1080','merged',label,msg=>reports.push([label,msg]));
      await flush();
    },
    async poll(label='A') {
      await this.start(label);
      calls.at(-1).resolve(Response.json({ok:true,job_id:label}));
      await flush();
      await this.advance(10000);
      const call=calls.at(-1);
      assert.equal(call.url,'/api/yt1080-status?id='+label);
      return call;
    },
    async advance(ms) {
      now+=ms;
      p.tick(ms);
      for(const fn of [...intervals.values()]) fn();
      await flush();
    },
    snapshot() {
      return [btn.disabled,btn.textContent,status.textContent,p.get('dlProgTxt').textContent,
        p.get('dlProg').style.display,p.boxes.length,reports.slice()];
    }
  };
}

for (const [name,deliver,reset] of [
  ['accepted',call=>call.resolve(Response.json({ok:true,job_id:'A'},{headers:{'X-Human-Token':'used'}})),1],
  ['HTTP failure',call=>call.resolve(Response.json({ok:false,error:'unavailable'},{status:503})),0],
  ['queue full',call=>call.resolve(Response.json({ok:false,code:'QUEUE_FULL'},{status:429})),0],
  ['invalid JSON',call=>call.resolve(new Response('<html>',{status:502})),1],
  ['network failure',call=>call.reject(Error('offline')),1],
  ['human rejection',call=>call.resolve(Response.json({ok:false,code:'HUMAN_FAILED'},{status:403})),1]
]) test('late submission settles its token without changing B: '+name,async()=>{
  const p=setup();
  await p.start('A');
  assert.equal(p.calls[0].init.headers['X-Turnstile-Token'],'A-token');
  await p.start('B');
  const before=p.snapshot();
  assert.ok(p.btn.disabled);
  deliver(p.calls[0]);
  await flush();
  assert.equal(p.resets,reset);
  assert.equal(p.c.tsPassUntil > p.c.Date.now(),name==='accepted');
  assert.deepEqual(p.snapshot(),before);
  assert.equal(p.intervals.size,0);
});

for (const failed of [false,true]) test('late verification cannot submit or unlock B, failed='+failed,async()=>{
  const p=setup(), gate=Promise.withResolvers();
  p.c.ensureHumanPass=()=>gate.promise;
  await p.start('A');
  p.c.ensureHumanPass=async()=>{};
  await p.start('B');
  const before=p.snapshot();
  if (failed) gate.reject(Error('old challenge')); else gate.resolve();
  await flush();
  assert.deepEqual(p.snapshot(),before);
  assert.equal(p.calls.length,1);
});

for (const outcome of ['error','offline','running','done']) test('a replaced result silences in-flight polling: '+outcome,async()=>{
  const p=setup(), call=await p.poll();
  p.c.clearMedia();
  p.status.textContent='new result';
  const before=p.snapshot();
  if (outcome==='offline') call.reject(Error('offline'));
  else call.resolve(Response.json({ok:true,status:outcome,filename:'A.mp4'}));
  await flush();
  assert.deepEqual(p.snapshot(),before);
  assert.equal(p.c.loadHistory().length,outcome==='done'?1:0);
  assert.equal(p.calls.length,2);
  assert.equal(p.intervals.size,0);
  assert.equal(call.init.signal?.aborted,true);
  assert.equal(p.btn.disabled,false);
});

test('old timer cannot clear a newer poll, duplicate pending ticks do not overlap',async()=>{
  const p=setup(), a=await p.poll(), oldTick=[...p.intervals.values()][0];
  await p.advance(10000);
  assert.equal(p.calls.length,2);
  const b=await p.poll('B');
  const before=p.snapshot();
  oldTick();
  a.resolve(Response.json({ok:false,error:'late'}));
  await flush();
  assert.equal(p.calls.length,4);
  assert.equal(p.intervals.size,1);
  assert.deepEqual(p.snapshot(),before);
  b.resolve(Response.json({ok:false,error:'busy'}));
  await flush();
  assert.equal(p.intervals.size,0);
  assert.equal(p.btn.disabled,false);
  assert.match(p.status.textContent,/busy/);
});

test('a live failure permits retry, a transient poll error keeps polling until timeout',async()=>{
  const p=setup();
  await p.start('A');
  p.calls[0].reject(Error('bad connection'));
  await flush();
  assert.equal(p.btn.disabled,false);
  assert.match(p.status.textContent,/bad connection/);
  p.setToken('fresh-token');
  const b=await p.poll('B');
  b.reject(Error('temporary'));
  await flush();
  assert.equal(p.btn.disabled,true);
  assert.match(p.status.textContent,/继续等/);
  await p.advance(910000);
  assert.match(p.status.textContent,/超时/);
  assert.equal(p.btn.disabled,false);
  assert.equal(p.intervals.size,0);
});

test('current verification failure or missing token releases the merge button',async()=>{
  const p=setup();
  p.c.ensureHumanPass=async()=>{throw Error('verify failed');};
  await p.start('A');
  assert.equal(p.btn.disabled,false);
  assert.equal(p.status.textContent,'verify failed');
  p.setToken('');
  p.c.ensureHumanPass=async()=>{};
  await p.start('B');
  assert.equal(p.btn.disabled,false);
  assert.equal(p.status.textContent,'need verification');
  assert.equal(p.calls.length,0);
});

test('current completion records one history item and saves exactly one file',async()=>{
  const p=setup(), poll=await p.poll();
  poll.resolve(Response.json({ok:true,status:'done',filename:'A.mp4',size:2048}));
  await flush();
  assert.equal(p.intervals.size,0);
  assert.equal(p.c.loadHistory()[0].jobId,'A');
  assert.equal(p.calls[2].url,'/api/yt1080-file?id=A');
  p.calls[2].resolve(response(2048));
  await flush();
  assert.equal(p.downloads.length,1);
  p.downloads[0].resolve({type:'video/mp4',size:2048});
  await flush();
  assert.equal(p.boxes.length,1);
  assert.equal(p.c._pendingFile.name,'A.mp4');
  assert.equal(p.c.activeDownload,null);
  assert.equal(p.btn.disabled,false);
  assert.equal(p.timers.size,0);
});

test('replacing a history probe clears its timeout immediately and ignores a late response',async()=>{
  const p=setup();
  p.c.downloadMerged('A','A.mp4',true);
  await flush();
  await p.start('B');
  const before=p.snapshot();
  assert.ok(p.calls[0].init.signal.aborted);
  assert.equal(p.timers.size,1, 'only B submission deadline remains');
  assert.ok(p.timers.has(p.c.mergeTask.timeout));
  const old=response();
  p.calls[0].resolve(old);
  await flush();
  assert.equal(old.state.cancels,1);
  assert.equal(p.downloads.length,0);
  assert.deepEqual(p.snapshot(),before);
});

test('discarded in-page download cannot report progress or save after switching media',async()=>{
  const p=setup();
  p.c.downloadMerged('A','A.mp4',true);
  await flush();
  p.calls[0].resolve(response(2048));
  await flush();
  const a=p.downloads[0];
  p.c.clearMedia();
  await p.start('B');
  const before=p.snapshot();
  a.progress(2048,2048);
  a.resolve({size:2048,type:'video/mp4'});
  await flush();
  assert.deepEqual(p.snapshot(),before);
  assert.equal(p.c._pendingFile,null);
});

test('late response body settles the consumed token without clearing a newer challenge',async()=>{
  const p=setup(), body=Promise.withResolvers();
  await p.start('A');
  p.calls[0].resolve({status:200,headers:new Headers({'X-Human-Token':'used'}),text:()=>body.promise});
  await flush();
  const gate=Promise.withResolvers();
  p.c.ensureHumanPass=()=>gate.promise;
  await p.start('B');
  p.setToken('B-token');
  body.resolve(JSON.stringify({ok:true,job_id:'A'}));
  await flush();
  assert.ok(p.c.tsPassUntil > p.c.Date.now());
  gate.resolve();
  await flush();
  assert.equal(p.calls[1].init.headers['X-Turnstile-Token'],'B-token');
  assert.equal(p.intervals.size,0);
});

test('late network failure cannot invalidate the fresh token of a waiting task',async()=>{
  const p=setup(), gate=Promise.withResolvers();
  await p.start('A');
  p.c.ensureHumanPass=()=>gate.promise;
  await p.start('B');
  p.setToken('B-token');
  p.calls[0].reject(Error('A failed'));
  await flush();
  assert.equal(p.c.tsPassUntil,0);
  gate.resolve();
  await flush();
  assert.equal(p.calls.length,2);
  assert.equal(p.calls[1].init.headers['X-Turnstile-Token'],'B-token');
});

test('a valid late completion cannot change which history item an existing button downloads',async()=>{
  const p=setup(), a=await p.poll();
  p.c.clearMedia();
  p.c.saveHistory({jobId:'B',filename:'B.mp4',label:'B'});
  const button={getAttribute:()=> '0'}, remove={getAttribute:()=> '0'};
  p.get('mergeHistoryPanel').querySelectorAll=selector=>selector==='[data-hist-dl]'?[button]:[remove];
  p.c.renderHistory();
  a.resolve(Response.json({ok:true,status:'done',filename:'A.mp4'}));
  await flush();
  assert.equal(p.c.loadHistory().length,2);
  assert.equal(p.calls.length,2);
  button.onclick();
  await flush();
  assert.equal(p.calls[2].url,'/api/yt1080-file?id=B');
  remove.onclick();
  assert.deepEqual(Array.from(p.c.loadHistory(),item=>item.jobId),['A']);
  p.hide();
});

test('pagehide cleans up a pending poll and a failed body read cannot change a new status',async()=>{
  const p=setup(), a=await p.poll(), body=Promise.withResolvers();
  a.resolve({status:200,text:()=>body.promise});
  await flush();
  p.hide();
  assert.equal(p.intervals.size,0);
  assert.ok(a.init.signal?.aborted);
  await p.start('B');
  const before=p.snapshot();
  body.reject(Error('late read error'));
  await flush();
  assert.deepEqual(p.snapshot(),before);
});

test('probe timeout restores the button and a late success cannot start downloading',async()=>{
  const p=setup();
  p.c.downloadMerged('A','A.mp4',true);
  await flush();
  await p.advance(45000);
  assert.ok(p.calls[0].init.signal.aborted);
  assert.equal(p.btn.disabled,false);
  assert.match(p.status.textContent,/超时/);
  p.calls[0].resolve(response());
  await flush();
  assert.equal(p.timers.size,0);
  assert.equal(p.downloads.length,0);
});

test('a late download failure cannot unlock the next merge or update its progress',async()=>{
  const p=setup();
  p.c.downloadMerged('A','A.mp4',true);
  await flush();
  p.calls[0].resolve(response());
  await flush();
  const a=p.downloads[0];
  p.c.clearMedia();
  await p.start('B');
  const before=p.snapshot();
  a.control.options.onState('paused','old progress');
  a.reject(Error('late download failure'));
  await flush();
  assert.deepEqual(p.snapshot(),before);
});

test('stale rejection still invalidates the pass while preserving a different token',async()=>{
  const p=setup();
  p.c.tsPassUntil=p.c.Date.now()+60000;
  await p.start('A');
  p.setToken('B-token');
  await p.start('B');
  const before=p.snapshot();
  p.calls[0].resolve(Response.json({ok:false,code:'HUMAN_REQUIRED'},{status:403}));
  await flush();
  assert.equal(p.c.tsPassUntil,0);
  assert.equal(p.c.humanToken(),'B-token');
  assert.deepEqual(p.snapshot(),before);
});

test('HTTP failure claiming completion cannot add history or open a download',async()=>{
  const p=setup(), poll=await p.poll();
  poll.resolve(Response.json({ok:true,status:'done',filename:'invalid.mp4'},{status:502}));
  await flush();
  assert.equal(p.intervals.size,0);
  assert.equal(p.btn.disabled,false);
  assert.equal(p.c.loadHistory().length,0);
  assert.equal(p.calls.length,2);
  assert.match(p.status.textContent,/查询失败/);
});

function cardPage() {
  const p=setup(), children=[];
  runInNewContext(section('  function offerServerMerge(', '  function resLabel('),p.c);
  Object.assign(p.get('mergeQuality'),{value:'1080|merged',selectedIndex:0,options:[{text:'1080P'}]});
  const button=p.c.offerServerMerge({appendChild:el=>children.push(el)},{videoId:'A'});
  const hint=children[1];
  // Track transitions as well as the final state across the probe and download.
  const changes=[];
  let disabled=false;
  Object.defineProperty(button,'disabled',{
    get:()=>disabled,
    set(value){ if (value!==disabled) changes.push(value); disabled=value; }
  });
  async function poll() {
    button.click();
    await flush();
    p.calls.at(-1).resolve(Response.json({ok:true,job_id:'A'}));
    await flush();
    await p.advance(10000);
    const call=p.calls.at(-1);
    assert.equal(call.url,'/api/yt1080-status?id=A');
    return call;
  }
  async function probe() {
    const call=await poll();
    call.resolve(Response.json({ok:true,status:'done',filename:'A.mp4',size:2048}));
    await flush();
    assert.equal(p.calls.at(-1).url,'/api/yt1080-file?id=A');
    return p.calls.at(-1);
  }
  return {p,button,hint,changes,poll,probe};
}

test('history download replaces a card merge and the same card can submit again',async()=>{
  const {p,button,poll}=cardPage(), old=await poll();
  assert.equal(button.disabled,true);
  p.c.saveHistory({jobId:'H',filename:'H.mp4',label:'history'});
  const history={getAttribute:()=> '0'};
  p.get('mergeHistoryPanel').querySelectorAll=selector=>selector==='[data-hist-dl]'?[history]:[];
  p.c.renderHistory();
  history.onclick();
  await flush();
  assert.ok(old.init.signal.aborted);
  assert.equal(p.calls.at(-1).url,'/api/yt1080-file?id=H');
  p.calls.at(-1).resolve(response());
  await flush();
  p.downloads[0].resolve({size:2048,type:'video/mp4'});
  await flush();
  assert.equal(p.c._pendingFile.name,'H.mp4');
  assert.equal(p.btn.disabled,false);
  assert.equal(button.disabled,false);
  p.click('close');
  button.click();
  await flush();
  assert.equal(p.calls.length,4);
  assert.match(p.calls[3].url,/yt1080-start/);
  const before=p.snapshot();
  old.resolve(Response.json({ok:true,status:'done',filename:'A.mp4'}));
  await flush();
  assert.equal(p.c.loadHistory().length,2);
  assert.equal(button.disabled,true);
  assert.deepEqual(p.snapshot(),before);
  assert.equal(p.calls.length,4);
  p.hide();
});

test('an active download refuses a card click without ever locking the card',async()=>{
  const {p,button,changes}=cardPage(), errors=[];
  p.c.showError=msg=>errors.push(msg);
  const control=p.c.beginDownload();
  button.click();
  await flush();
  assert.match(errors[0],/当前下载/);
  assert.equal(p.c.activeDownload,control);
  assert.equal(p.calls.length,0);
  p.c.finishDownload(control);
  assert.deepEqual(changes,[]);
  button.click();
  await flush();
  assert.equal(button.disabled,true);
  assert.equal(p.calls.length,1);
  p.hide();
});

for (const outcome of ['success','failure','cancel','pagehide']) test('card stays locked through automatic file handoff: '+outcome,async()=>{
  const {p,button,changes,probe}=cardPage(), call=await probe();
  assert.equal(button.disabled,true);
  call.resolve(response());
  await flush();
  assert.deepEqual(changes,[true]);
  const dl=p.downloads[0];
  if (outcome==='success') dl.resolve({size:2048,type:'video/mp4'});
  if (outcome==='failure') dl.reject(Error('offline'));
  if (outcome==='cancel') {
    dl.control.cancel=()=>dl.reject(Error('cancelled'));
    p.get('dlCancel').click();
  }
  if (outcome==='pagehide') p.hide();
  await flush();
  assert.equal(p.c.activeDownload,null);
  assert.equal(p.btn.disabled,false);
  assert.deepEqual(changes,[true,false]);
  assert.equal(p.boxes.length,outcome==='success'?1:0);
  if (outcome==='pagehide') {
    button.click();
    await flush();
    const before=p.snapshot();
    dl.reject(Error('late failure'));
    await flush();
    assert.deepEqual(p.snapshot(),before);
    assert.equal(button.disabled,true);
    p.hide();
  }
});

test('card unlocks when the in-page download controller cannot start',async()=>{
  const {p,button,changes,probe}=cardPage(), call=await probe();
  p.c.window.YTFetch.createControl=()=>{throw Error('controller unavailable');};
  call.resolve(response());
  await flush();
  assert.equal(p.c.activeDownload,null);
  assert.equal(p.btn.disabled,false);
  assert.equal(p.downloads.length,0);
  assert.equal(p.timers.size,0);
  assert.deepEqual(changes,[true,false]);
  button.click();
  await flush();
  assert.match(p.calls.at(-1).url,/yt1080-start/);
  p.hide();
});

test('card unlocks after handing a small file to the browser without the save component',async()=>{
  const {p,changes,probe}=cardPage(), call=await probe();
  p.c.window.JxVideoSave=undefined;
  call.resolve(response());
  await flush();
  assert.deepEqual(p.links,['/api/yt1080-file?id=A']);
  assert.equal(p.downloads.length,0);
  assert.equal(p.btn.disabled,false);
  assert.deepEqual(changes,[true,false]);
  await p.advance(2000);
  assert.equal(p.timers.size,0);
});

for (const stage of ['verification','submission','poll timeout','probe timeout']) test('card unlocks for retry after '+stage,async()=>{
  const {p,button,hint,changes,poll,probe}=cardPage();
  if (stage==='verification') {
    p.c.ensureHumanPass=async()=>{throw Error('challenge failed');};
    button.click();
    await flush();
    p.c.ensureHumanPass=async()=>{};
  } else if (stage==='submission') {
    button.click();
    await flush();
    p.calls[0].resolve(Response.json({ok:false,error:'busy'},{status:503}));
    await flush();
  } else if (stage==='poll timeout') {
    await poll();
    await p.advance(910000);
  } else {
    await probe();
    await p.advance(45000);
  }
  assert.match(hint.textContent,/challenge failed|busy|超时/);
  assert.deepEqual(changes,[true,false]);
  assert.equal(p.btn.disabled,false);
  assert.equal(p.intervals.size+p.timers.size,0);
  const count=p.calls.length;
  button.click();
  await flush();
  assert.equal(p.calls.length,count+1);
  assert.equal(button.disabled,true);
  p.hide();
});

test('late submission cannot unlock a new task on the same card or replace its hint',async()=>{
  const {p,button,hint,changes}=cardPage();
  button.click();
  await flush();
  p.c.clearMedia();
  assert.equal(button.disabled,false);
  p.setToken('B-token');
  button.click();
  await flush();
  const before=p.snapshot(), text=hint.textContent;
  p.calls[0].resolve(Response.json({ok:false,code:'HUMAN_FAILED'},{status:403}));
  await flush();
  assert.deepEqual(changes,[true,false,true]);
  assert.deepEqual(p.snapshot(),before);
  assert.equal(hint.textContent,text);
  assert.equal(p.c.humanToken(),'B-token');
  p.hide();
});

test('large-file hand-off cancels the probe deadline and releases its card button', async () => {
  const { p, button, probe } = cardPage();
  const call = await probe();
  const decisions = [];
  p.c.window.JxVideoSave.large = (...args) => { decisions.push(args); return true; };
  call.resolve(response(120 * 1048576));
  await flush();
  assert.deepEqual(decisions, [['/api/yt1080-file?id=A', 'A.mp4']]);
  assert.equal(p.c.mergeTask, null);
  assert.equal(button.disabled, false);
  assert.equal(p.btn.disabled, false);
  assert.equal(p.timers.size, 0);
  const before = p.snapshot();
  await p.advance(60000);
  assert.deepEqual(p.snapshot(), before);
  assert.doesNotMatch(p.status.textContent, /超时/);
});

test('submission deadline aborts the POST and a late response cannot start polling', async () => {
  const p = setup();
  await p.start('A');
  const call = p.calls[0];
  await p.advance(30000);
  assert.equal(call.init.signal.aborted, true);
  assert.equal(p.btn.disabled, false);
  assert.equal(p.c.mergeTask, null);
  assert.match(p.status.textContent, /提交超时/);
  call.resolve(Response.json({ok:true, job_id:'late'}));
  await flush();
  assert.equal(p.intervals.size, 0);
  assert.equal(p.timers.size, 0);
});
