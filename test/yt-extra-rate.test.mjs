import test from 'node:test';
import assert from 'node:assert/strict';
import {sqliteD1} from './helpers/d1.mjs';
import {permitted} from './helpers/permit.mjs';
import worker from '../_worker.js';

const VID = 'dQw4w9WgXcQ', IP = '198.51.100.9';
const call = (env, ip = IP, path = '/api/yt-hd', vid = VID) => worker.fetch(new Request(
  'https://youtubejiexisite.pages.dev' + path + '?url=' + encodeURIComponent('https://youtu.be/' + vid),
  { headers: { 'cf-connecting-ip': ip } }), env, { waitUntil() {} });
function fixture(t) {
  const db = sqliteD1();
  let now = Date.parse('2026-12-21T12:00:00+08:00');
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.includes('/story/api/')) return Response.json({code:2000,data:{resources:[{url:'https://rr1.googlevideo.com/v',type:'video'}]}});
    if (url.includes('/player')) return Response.json({playabilityStatus:{status:'OK'},streamingData:{
      formats:[{url:'https://rr1.googlevideo.com/p', mimeType:'video/mp4; codecs="avc1.4d401f, mp4a.40.2"',height:1080,itag:22}]}});
    return new Response('');
  });
  return {
    db, env:{...permitted, REDFOX_API_KEY:'mock', TURNSTILE_DISABLED:'1', PARSE_DB:db},
    setTime(value) { now = Date.parse(value + '+08:00'); },
    count(key) { return db.db.prepare('SELECT n FROM rate_counter WHERE k=?').get(key)?.n; }
  };
}

test('成功解析与发票同批结算。小票绑定 IP 和视频，只有第一次高清请求免费', async t => {
  const {env,count} = fixture(t);
  assert.equal((await call(env, IP, '/api/parse')).status, 200);
  assert.equal(count('youtube:' + IP + ':2026-12-21'), 1);
  const ticket = 'ytt:hd:' + IP + ':' + VID, key = 'youtube_hd:' + IP + ':2026-12-21';
  assert.equal(count(ticket), 0);
  await call(env, '198.51.100.10');
  assert.equal(count(ticket), 0);
  assert.equal(count('youtube_hd:198.51.100.10:2026-12-21'), 1);
  assert.equal((await call(env)).status, 200);
  assert.equal(count(ticket), 1);
  assert.equal(count(key), undefined);
  await call(env);
  assert.equal(count(key), 1);
  await call(env, IP, '/api/parse');
  assert.equal(count(ticket), 0);
  await call(env, IP, '/api/yt-hd', 'mOzcOE03prg');
  assert.equal(count(ticket), 0);
  assert.equal(count(key), 2);
});

test('发票写入故障回滚解析计次，返回 503，不给出虚假的成功结果', async t => {
  const {env,db,count} = fixture(t);
  db.db.exec("CREATE TRIGGER fail_ticket BEFORE INSERT ON rate_counter WHEN NEW.k LIKE 'ytt:%' BEGIN SELECT RAISE(ABORT, 'storage'); END;");
  assert.equal((await call(env, IP, '/api/parse')).status, 503);
  assert.equal(count('youtube:' + IP + ':2026-12-21'), 0);
  assert.equal(count('ytt:hd:' + IP + ':' + VID), undefined);
});

test('小票十分钟到期，过期请求走高清额度', async t => {
  const {env,setTime,count} = fixture(t);
  await call(env, IP, '/api/parse');
  setTime('2026-12-21T12:10:00');
  await call(env);
  assert.equal(count('youtube_hd:' + IP + ':2026-12-21'), 1);
});

test('平日同 IP 并发 30 次只放 20 次，圣诞期间高清额度豁免，活动结束自动恢复', async t => {
  const {env,setTime} = fixture(t);
  for (const [date, limited] of [['2026-12-24',true],['2026-12-25',false],['2027-01-01',false],['2027-01-02',true]]) {
    setTime(date + 'T00:00:00');
    const rs = await Promise.all(Array.from({length:30}, () => call(env)));
    assert.equal(rs.filter(r => r.status === 429).length, limited ? 10 : 0, date);
    assert.equal(rs.filter(r => r.status === 200).length, limited ? 20 : 30, date);
  }
});

test('D1 挂了，高清接口拒绝访问', async t => {
  const {env} = fixture(t);
  env.PARSE_DB = {prepare(){throw Error('D1 down');}};
  const r = await call(env);
  assert.equal(r.status, 503);
  assert.match((await r.json()).error, /服务繁忙/);
});

test('a paid final parse can refresh once at quota without charging the user again', async t => {
  const {env,db,count} = fixture(t);
  db.db.exec('CREATE TABLE media_guard(k TEXT PRIMARY KEY, exp INTEGER NOT NULL)');
  const day='youtube:' + IP + ':2026-12-21';
  db.db.prepare('INSERT INTO rate_counter VALUES(?,?,?,?)').run(day,19,0,Date.now()+86400000);
  const send=renew=>worker.fetch(new Request('https://youtubejiexisite.pages.dev/api/parse?url='+encodeURIComponent('https://youtu.be/'+VID),{
    headers:{'CF-Connecting-IP':IP,'X-Jx-Task':'1',...(renew?{'X-Jx-Renew':renew}:{})}
  }),env,{waitUntil(){}});
  const response=await send();
  assert.equal(response.status,200);
  const token=response.headers.get('X-Jx-Renew');
  assert.ok(token);
  assert.equal(count(day),20);
  const renewed=await send(token);
  assert.equal(renewed.status,200);
  assert.equal(renewed.headers.get('X-Jx-Refreshed'),'1');
  assert.equal(renewed.headers.get('X-Jx-Renew'),null);
  assert.equal((await send(token)).status,409);
  assert.equal((await send()).status,429);
  assert.equal(count(day),20);
});

test('only HTTPS YouTube URLs without user info or nonstandard ports reach the upstream', async t => {
  const {env,db}=fixture(t);
  for (const target of ['http://youtu.be/'+VID,'https://u:p@youtube.com/watch?v='+VID,'https://youtube.com:9000/watch?v='+VID]){
    for(const path of ['/api/parse','/api/yt-hd','/api/yt1080-start']){
      const request = new Request('https://youtubejiexisite.pages.dev'+path+'?url='+encodeURIComponent(target),{
        headers:{'CF-Connecting-IP':IP},method:path==='/api/yt1080-start'?'POST':'GET'
      });
      const r=await worker.fetch(request,{...env,YT_MERGE_TOKEN:'test'});
      assert.equal(r.status,400);
    }
  }
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM rate_counter').get().n,0);
});

test('解析与高清共用同一视频 ID，短链路径优先于无关的查询参数', async t => {
  const {env,count}=fixture(t);
  const ticket='ytt:hd:'+IP+':'+VID;
  for (const link of [
    'https://YOUTU.BE/'+VID+'?v=BBBBBBBBBBB',
    'https://www.youtube-nocookie.com/embed/'+VID,
    'https://youtube.com/shorts/'+VID+'/?feature=shared',
    'https://music.youtube.com/watch?list=PL123&v='+VID,
  ]) {
    for (const path of ['/api/parse','/api/yt-hd']) {
      const r=await worker.fetch(new Request('https://youtubejiexisite.pages.dev'+path+'?url='+encodeURIComponent(link),
        {headers:{'CF-Connecting-IP':IP}}),env);
      assert.equal(r.status,200);
      assert.equal((await r.json()).videoId,VID);
      assert.equal(count(ticket),path==='/api/parse'?0:1);
    }
  }
  assert.equal(count('youtube_hd:'+IP+':2026-12-21'),undefined);
});

test('解析预留记录消失时拒绝发票，不留下可核销的高清小票', async t => {
  const {env,db,count}=fixture(t);
  const batch=db.batch.bind(db);
  db.batch=statements=>{
    db.db.exec("DELETE FROM rate_counter WHERE k LIKE 'youtube:%'");
    return batch(statements);
  };
  assert.equal((await call(env,IP,'/api/parse')).status,503);
  assert.equal(count('ytt:hd:'+IP+':'+VID),undefined);
});
