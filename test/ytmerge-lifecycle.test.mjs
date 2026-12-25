import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { CORE_VERSION } from '../ffmpeg/index.js';

const source = readFileSync(new URL('../ytmerge.js', import.meta.url), 'utf8');
const adapter = source.slice(0, source.indexOf('window.YTFetch =')).replace("await import(FF_BASE + 'index.js')", 'bindings');

function harness({ workerFS=true, failAt='', retry=false } = {}) {
  const created = [], revoked = [], listeners = new Set(), workers = [];
  const window = {
    YT_FF_CDNS: retry ? ['/broken/','/local/'] : ['/local/'],
    addEventListener(name,callback) { assert.equal(name,'pagehide'); listeners.add(callback); },
    removeEventListener(name,callback) { assert.equal(name,'pagehide'); listeners.delete(callback); }
  };
  class FFmpeg {
    constructor(){ workers.push(this);this.writes=[];this.terminated=false; }
    async load({coreURL, wasmURL}) {
      assert.ok(created.includes(coreURL) && !revoked.includes(coreURL));
      assert.ok(created.includes(wasmURL) && !revoked.includes(wasmURL));
      if(failAt==='load') throw new Error('broken module');
    }
    terminate(){ this.terminated=true; }
    on(type,fn){ assert.equal(type,'progress'); this.callback=fn; }
    off(type,fn){ assert.equal(type,'progress'); assert.equal(this.callback,fn); this.callback=null; }
    async createDir(path){ assert.equal(path,'/input'); }
    async mount(type,{blobs},path){
      assert.equal(type,'WORKERFS'); assert.equal(path,'/input');
      this.tracks=blobs;
      return workerFS;
    }
    async writeFile(name,data){ this.writes.push([name,data.byteLength]); }
    async exec(args) {
      assert.deepEqual(revoked,created, 'release after LOAD, before the merge');
      this.command=args;
      return failAt==='exec' ? 1 : 0;
    }
    async readFile(){
      if(failAt==='read')throw new Error('read failed');
      return new Uint8Array([1,2,3]);
    }
  }
  const URL = {
    createObjectURL(){const url='blob:'+created.length;created.push(url);return url;},
    revokeObjectURL(url){revoked.push(url);}
  };
  async function fetch(url, init) {
    assert.ok(init.signal);
    assert.ok(url.includes('@ffmpeg/core@'+CORE_VERSION+'/'));
    if (url.startsWith('/broken/') && url.endsWith('.wasm')) return new Response(null,{status:502});
    return new Response('binary');
  }
  runInNewContext(adapter, {window,fetch,URL,Blob,AbortController,setTimeout,clearTimeout,TextDecoder,bindings:{FFmpeg,CORE_VERSION}});
  return {workers, created, revoked, listeners, merge:window.YTMerge.merge};
}

test('WASM bootstrap revokes partial CDN URLs and mounted inputs avoid full copies', async () => {
  const f = harness({retry:true});
  const video = new Blob(['mp4']), audio = new Blob(['mp4a']);
  const result = await f.merge(video,audio);
  assert.equal(result.size,3);
  assert.equal(f.workers.length,2);
  assert.ok(f.workers.every(ff=>ff.terminated));
  const ff=f.workers.at(-1);
  assert.equal(ff.tracks[0].data,video);
  assert.equal(ff.tracks[1].data,audio);
  assert.equal(ff.writes.length,0);
  assert.equal(ff.command[1],'/input/v.mp4');
  assert.equal(ff.command[ff.command.indexOf('-c:a')+1],'copy');
  assert.equal(f.created.length,3);
  assert.deepEqual(f.revoked,f.created);
  assert.equal(f.listeners.size,0);
});

test('older cores accept transferred fallback inputs and non-AAC audio is transcoded', async () => {
  const f = harness({workerFS:false});
  await f.merge(new Blob(['mp4']),new Blob(['Opus']));
  const ff=f.workers[0];
  assert.deepEqual(ff.writes,[['v.mp4',3],['a.m4a',4]]);
  assert.equal(ff.command[ff.command.indexOf('-c:a')+1],'aac');
  assert.equal(ff.terminated,true);
  assert.deepEqual(f.revoked,f.created);
});

for (const failAt of ['load','exec','read']) test('release the worker and core URLs on '+failAt+' failure', async () => {
  const f = harness({failAt});
  await assert.rejects(f.merge(new Blob(['mp4']),new Blob(['aac'])));
  assert.equal(f.workers[0].terminated,true);
  assert.equal(f.listeners.size,0);
  assert.deepEqual(f.revoked,f.created);
  assert.equal(f.created.length,2);
});

test('progress callbacks are bounded for bursty downloads and still deliver the final byte count', async () => {
  const events=[], context={window:{},Blob,AbortController,Date:{now:()=>100},setTimeout,clearTimeout,
    fetch:async()=>new Response(new ReadableStream({
      start(controller){ for(let i=0;i<2000;i++) controller.enqueue(new Uint8Array(64));controller.close(); }
    }),{headers:{'Content-Length':String(2000*64)}})
  };
  runInNewContext(source.slice(source.indexOf('window.YTFetch =')),context);
  const out=await context.window.YTFetch.getProxy('/sample',null,(n,total)=>events.push([n,total]));
  assert.equal(out.size,128000);
  assert.deepEqual(events.at(-1),[128000,128000]);
  assert.ok(events.length<=21,'bounded by 5% milestones on a fast stream');
});
