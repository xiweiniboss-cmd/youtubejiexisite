import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { page, response, limit, flush } from './helpers/save-fixture.mjs';

const html = readFileSync('index.html','utf8');
function section(from, to) {
  const start = html.indexOf(from), end = html.indexOf(to,start);
  assert.ok(start >= 0 && end > start);
  return html.slice(start,end);
}
function setup(...responses) {
  const p = page(...responses);
  const c = p.context;
  Object.assign(c, {$:p.get, dlHint:p.get('dlHint'), parseBtn:p.get('parseBtn'),
    setParseBtn(){},resetParseBtn(){},hideError(){},showError(err){ p.error = err; }});
  runInNewContext(section('  var activeDownload = null;', '  function downloadResource(') +
    section('  var mergeBtn = ', '  function mergeChoice('), c);
  p.download = () => c.__hkSave({size:2048,type:'video/mp4'},'v.mp4');
  return p;
}

test('page keeps a reusable save button through cancellation and close, discard clears it',async () => {
  const p = setup(response());
  p.download();
  await flush();
  await p.click('share');
  p.click('close');
  assert.equal(p.get('saveBtn').style.display,'block');
  p.context.window.__saveFile();
  await p.click('share');
  assert.equal(p.shared.length,2);
  assert.equal(p.shared[0],p.shared[1]);
  assert.equal(p.requests.length,0);
  p.click('discard');
  assert.equal(p.context._pendingFile,null);
  assert.equal(p.get('saveBtn').style.display,'none');
});

test('pagehide releases pending video and ignores late sharing callbacks',async () => {
  const p = setup(response());
  p.download();
  await flush();
  let reject;
  p.context.navigator.share = () => new Promise((_,no)=>{reject=no;});
  const share = p.click('share');
  p.hide();
  reject(new DOMException('cancel','AbortError'));
  await share;
  p.context.window.__saveFile();
  assert.equal(p.context._pendingFile,null);
  assert.equal(p.boxes.length,1);
});

test('rendering a new result invalidates the previous save action',async () => {
  const p = setup(response());
  const c = p.context;
  Object.assign(c,{resultBox:p.get('result'),result:p.get('result'),mediaBox:p.get('media'),
    resList:p.get('resList'), dlBtn:p.get('dlBtn'), clearPrevTimer(){}, fileName:()=> 'new.mp4'});
  c.dlHint.getAttribute = () => '';
  p.download();
  await flush();
  await p.click('share');
  p.click('close');
  runInNewContext(section('  function renderResult(d){','\n  }') + '\n  }',c);
  c.renderResult({title:'next'});
  c.window.__saveFile();
  await flush();
  assert.equal(p.boxes.length,1);
  assert.equal(p.shared.length,1);
  assert.equal(c._pendingFile,null);
});

test('audio-only save uses audio/mp4 and bypasses the video sheet',async()=>{
  const p = setup();
  p.context.__hkSave({size:2048,type:'application/octet-stream'},'audio.m4a');
  await flush();
  assert.equal(p.boxes.length,0);
  assert.equal(p.shared[0].type,'audio/mp4');
  p.context.window.__saveFile();
  assert.equal(p.shared[0],p.shared[1]);
  assert.equal(p.requests.length,0);
});

test('in-page merge uses both tracks and saves a result larger than the shared limit',async()=>{
  const p = setup();
  const c = p.context;
  Object.assign(c,{ensureHumanPass:async()=>{},streamSpec:()=>({}),fileName:(n,ext)=>n+'.'+ext});
  const tracks = [{size:limit,type:'video/mp4'},{size:2048,type:'audio/mp4'}];
  c.window.YTFetch = {
    createControl:()=>({guard:x=>x,finish(){},fail(e){throw e;}}),
    get:async (url,type,progress)=>{const t = tracks[url];assert.equal(type,t.type);progress(t.size,t.size);return t;}
  };
  c.window.YTMerge = {preload:async()=>{},merge:async (v,a)=>{
    assert.equal(v,tracks[0]); assert.equal(a,tracks[1]);
    return {size:v.size+a.size,type:'video/mp4'};
  }};
  runInNewContext(section('  var _merging = false;', '  // 失败文案'),c);
  c.mergeDownload({url:0,size:limit,height:720},{url:1,size:2048},'sample',p.get('merge'));
  await flush();
  assert.equal(c.activeDownload,null);
  assert.equal(c._pendingFile.size,limit+2048);
  assert.equal(c._pendingFile.name,'sample_720P.mp4');
  p.tick(1500);
  assert.equal(p.timers.size,0);
  assert.equal(p.get('dlPause').onclick,null);
});
