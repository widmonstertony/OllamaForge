import assert from 'node:assert/strict';
import test from 'node:test';
import {EventEmitter, once} from 'node:events';
import {mkdtempSync,chmodSync,writeFileSync,renameSync,rmSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInbox,readSnapshot,sameMachine} from '../deepseek-progress/wechat-inbox.mjs';
import {apply} from '../deepseek-progress/index.mjs';

const local = {method:'GET',socket:{remoteAddress:'127.0.0.1',localPort:3080},
  headers:{host:'127.0.0.1:3080',origin:'http://127.0.0.1:3080','sec-fetch-site':'same-origin'}};
const request = headers=>({...local,headers:{...local.headers,...headers}});
class Response extends EventEmitter {
  headers = {};
  setHeader(k,v){this.headers[k]=v;}
  writeHead(code,headers){this.status=code;Object.assign(this.headers,headers);return this;}
  write(text){if(text.startsWith('data: '))this.emit('frame',JSON.parse(text.slice(6)));}
  end(body){this.body=body;this.emit('close');}
}
function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'forge-inbox-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'inbox.json');
  const commit=(revision,patch={})=>{
    const row={seq:revision,at:Date.now(),group:revision%2===0,kind:'text',title:'测试',sender:'成员',mention:true,
      preview:'你好',key:'hidden-id',raw:'private',chatWxid:'123@chatroom'};
    writeFileSync(file+'.next',JSON.stringify({version:1,heartbeat:Date.now(),status:'online',revision,
      items:[row],...patch}),{mode:0o600});
    renameSync(file+'.next',file);
  };
  commit(1);
  return {file,dir,commit};
}
test('web server requires its authenticated peer and local same-origin HTTP',()=>{
  let route;
  const dispose=applyWeb();
  function applyWeb(){
    let cancel;
    apply({effect:f=>{cancel=f();},webServer:{register:r=>{route=r;return ()=>{};}}});
    return cancel;
  }
  assert.equal(route.auth,'required');
  assert.ok(sameMachine(local));
  for(const req of [request({origin:'http://localhost:3080'}),request({'x-forwarded-host':'site'}),
      request({'sec-fetch-site':'cross-site'}),request({host:'evil.test:3080'}),request({host:'127.0.0.1:9000'}),
      {...local,socket:{...local.socket,remoteAddress:'192.168.1.5'}}]) {
    const res=new Response();
    route.handler(req,res);
    assert.equal(res.status,403);
    assert.equal(res.body,undefined);
  }
  const res=new Response();
  route.handler({...local,method:'POST'},res);
  assert.equal(res.status,405);
  dispose();
});
// Reading snapshots requires POSIX ownership and permission bits.
const posix = { skip: process.platform === 'win32' };
test('inbox is private, expiring and limited to named preview fields',posix,t=>{
  const {dir,file,commit}=setup(t);
  const server=createInbox({file,enabled:true});
  const res=new Response();
  server.handler(local,res);
  assert.equal(res.status,200);
  assert.match(res.headers['Cache-Control'],/no-store/);
  assert.doesNotMatch(res.body,/chatroom|hidden-id|private|成员/);
  assert.equal(JSON.parse(res.body).items[0].preview,'你好');
  assert.equal(readSnapshot(file,Date.now()+56_000).status,'offline');
  assert.equal(readSnapshot(file,Date.now()+86_500_000).items.length,0);
  chmodSync(file,0o644);
  assert.equal(readSnapshot(file).status,'error');
  commit(2);
  assert.equal(readSnapshot(file).items[0].sender,'成员');
  const link=join(dir,'link');
  symlinkSync(file,link);
  assert.equal(readSnapshot(link).status,'error');
  chmodSync(dir,0o755);
  assert.equal(readSnapshot(file).status,'error');
  server.close();
});
test('a new snapshot pushes a badge with no chat content, preview retrieval is separate',posix,async t=>{
  const {file,commit}=setup(t);
  const server=createInbox({file,enabled:true,watchMs:20});
  t.after(()=>server.close());
  const res=new Response();
  const first=once(res,'frame');
  server.handler(request({accept:'text/event-stream'}),res);
  assert.equal((await first)[0].revision,1);
  const second=once(res,'frame');
  commit(2);
  let id;
  try {
    const [frame]=await Promise.race([second,new Promise((_,reject)=>{id=setTimeout(()=>reject(Error('no new frame')),2000);})]);
    assert.equal(frame.lastMention,2);
    assert.equal(frame.revision,2);
    assert.equal(frame.count,1);
    assert.doesNotMatch(JSON.stringify(frame),/测试|成员|你好|chatroom|hidden-id|private/);
  } finally {clearTimeout(id);}
  res.end();
});
test('unconfigured local installations cannot read snapshots',t=>{
  const {file}=setup(t);
  const server=createInbox({file});
  const res=new Response();
  server.handler(local,res);
  assert.equal(res.status,404);
  server.close();
});
