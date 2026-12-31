import {createHmac,randomUUID,timingSafeEqual} from 'node:crypto';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

export function action(args){
  if(!args || !['on','off','read'].includes(args.action))return;
  if(args.brightness_pct!==undefined){
    const pct=args.brightness_pct;
    if(args.action!=='on'||!Number.isInteger(pct)||pct<1||pct>100)return;
    return ['on',String(pct)];
  }
  return [args.action];
}

export function parseRequest(text){
  // A consult is a proposal only. Never execute model text.
  const match=text.trim().match(/^LAMP (read|off|on)(?: ([1-9]\d?|100))?$/i);
  if(match)return action({action:match[1].toLowerCase(),brightness_pct:match[2]?Number(match[2]):undefined});
  if(!/灯|\blight\b/i.test(text))return;
  if(/查询|查看|多少|状态|目前|当前|what|check|status/i.test(text))return ['read'];
  if(/不要|别|取消|不是|don't|cancel/i.test(text))return;
  if(/亮度|%|百分之|brightness/i.test(text)){
    const numbers=text.replaceAll('百分之','').match(/\d+|[一二三四五六七八九十百]+/g);
    if(numbers?.length!==1)return;
    const n=numbers[0],digit=s=>'零一二三四五六七八九'.indexOf(s);
    const m=n.match(/^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/);
    const pct=Number(n)||(n==='一百'?100:m?(digit(m[1])||1)*10+digit(m[2]):digit(n));
    return action({action:'on',brightness_pct:pct});
  }
  if(/关.*灯|turn off/i.test(text))return ['off'];
  if(/开.*灯|turn on/i.test(text))return ['on'];
}

export async function runLamp(app,args){
  if(!app?.endsWith('/JarvisLamp.app')||!Array.isArray(args)||
      JSON.stringify(action({action:args[0],brightness_pct:args.length>1?Number(args[1]):undefined}))!==JSON.stringify(args))
    throw Error('Invalid light command');
  const dir=await mkdtemp(join(tmpdir(),'forge-lamp-'));
  try{
    const out=join(dir,'reply');
    await promisify(execFile)('/usr/bin/open',['-n','-W','--stdout',out,app,'--args',...args],
      {timeout:18000,env:{HOME:process.env.HOME,PATH:'/usr/bin:/bin'}});
    const line=(await readFile(out,'utf8')).split('\n').find(s=>s.startsWith('LAMP '));
    const {verified,state,brightness_pct}=JSON.parse(line.slice(5));
    if(verified!==true||!['on','off'].includes(state)||
       (args[0]!=='read'&&args[0]!==state)||(args[1]&&Number(args[1])!==brightness_pct))
      throw Error('Unverified');
    return {verified,state,brightness_pct};
  }finally{await rm(dir,{recursive:true,force:true})}
}

export function approval(id,key,notify,execute){
  let pending;
  function cancel(reason='已取消'){
    if(!pending)return;
    const p=pending;pending=null;clearTimeout(p.timer);
    p.resolve({error:reason});
  }
  return {
    cancel,
    ask(args){
      if(!key||!args)return Promise.resolve({error:'未绑定灯具或指令不明确'});
      if(pending)return Promise.resolve({error:'正在等待网页确认'});
      return new Promise(resolve=>{
        const nonce=randomUUID();
        pending={nonce,args,resolve,expires:Date.now()+45000,timer:setTimeout(()=>cancel('确认超时'),45000)};
        notify({type:'prompt',nonce,args});
      });
    },
    async answer(msg){
      const p=pending;
      if(!p||msg.id!==id||msg.nonce!==p.nonce)return;
      if(msg.type!=='approve'||Date.now()>=p.expires)return cancel();
      const expected=createHmac('sha256',key).update(JSON.stringify([id,p.nonce,p.args])).digest();
      const proof=Buffer.from(msg.key||'','hex');
      if(expected.length!==proof.length||!timingSafeEqual(expected,proof))return cancel('灯控密钥不正确');
      pending=null;clearTimeout(p.timer);
      try{p.resolve(await execute(p.args))}catch{p.resolve({error:'未能确认灯具状态 请检查家庭应用'})}
    }
  };
}
