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

async function helper(app,args){
  if(!app?.endsWith('/JarvisLamp.app'))throw Error('Invalid helper');
  const dir=await mkdtemp(join(tmpdir(),'forge-lamp-'));
  try{
    const out=join(dir,'reply');
    await promisify(execFile)('/usr/bin/open',['-n','-W','--stdout',out,app,'--args',...args],
      {timeout:27000,env:{HOME:process.env.HOME,PATH:'/usr/bin:/bin'}}).catch(err=>{if(err.code!==1)throw err});
    const line=(await readFile(out,'utf8')).split('\n').find(s=>s.startsWith('LAMP '));
    return JSON.parse(line.slice(5));
  }finally{await rm(dir,{recursive:true,force:true})}
}

export function temperature(mode,value){
  if(mode==='read'&&value===undefined)return ['climate','read'];
  if(mode==='set'&&Number.isFinite(value)&&value>=16&&value<=30&&Number.isInteger(value*2))return ['climate',String(value)];
}
export async function runClimate(app,args){
  const v=args[1];
  if(v!=='read'&&temperature('set',Number(v))?.[1]!==v)throw Error('Invalid temperature');
  const r=await helper(app,['climate',v]);
  if(!r.verified||!Number.isFinite(r.current)||!Number.isFinite(r.set))return {error:r.error==='mode_or_range'?'仅在制冷或制热模式可调温 未更改模式':'温控器未回读 请检查家庭应用'};
  return {verified:true,device:'climate',mode:r.mode,current:r.current,set:r.set,lower:r.lower};
}

export function resolveTarget(choices,name){
  if(typeof name!=='string'||!name.trim()||name.length>72)return;
  const normalize=s=>s.toLowerCase().replace(/[\s的]/g,'').replace(/燈/g,'灯').replace(/廳/g,'厅').replace(/頭/g,'头');
  const target=normalize(name).replace(/[。！？，、；,?! ]/g,'')
    .replace(/^(请|幫我|帮我|查询|查看|檢查|检查|读取|開啟|打开|关闭|把|将|调节|一下|问一下|現在|现在)+/,'')
    .replace(/(目前|当前|的)?(亮度|状态|調到|调到|设置成|是否|开着|是多少).*$/,'');
  if(!target)return;
  const matches=choices.filter(c=>[c.label,...c.aliases].some(n=>normalize(n)===target));
  if(matches.length&&matches.every(m=>JSON.stringify(m.ids)===JSON.stringify(matches[0].ids)))return matches[0];
}

export async function proposal(app,home,gate,args,target){
  if(!args||!home)return gate.ask(args);
  try{
    const {choices}=await helper(app,['catalog']);
    const match=resolveTarget(choices,target);
    if(!match)return {error:'请说清房间和灯名 也可指定房间全部灯或全屋灯光'};
    // Only the label and count are presented. Binding IDs never leave the Mac.
    return gate.ask([args[0],args[1]||'',match.label,match.ids.length],match.ids);
  }catch{return {error:'无法取得灯光清单 请检查家庭授权和 Mac 状态'}}
}

export async function runLamp(app,args,ids){
  const command=args[1]?[args[0],args[1]]:[args[0]];
  if(!Array.isArray(args)||args.length!==(ids?4:command.length)||
      JSON.stringify(action({action:args[0],brightness_pct:args[1]?Number(args[1]):undefined}))!==JSON.stringify(command))
    throw Error('Invalid light command');
  if(ids&&(!ids.length||ids.length!==args[3]||!ids.every(x=>/^[a-f0-9-]{36}$/i.test(x))))throw Error('Invalid lights');
  const result=await helper(app,ids?['lights',args[0],args[1]||'-',ids.join(',')]:command);
  const {verified,state,brightness_pct,count,min_pct,max_pct}=result;
  if(verified!==true||!['on','off','mixed'].includes(state)||(ids&&count!==ids.length)||
     (args[0]!=='read'&&args[0]!==state)||(args[1]&&Number(args[1])!==brightness_pct))
    throw Error('Unverified');
  return {verified,state,brightness_pct,count,min_pct,max_pct};
}

export function approval(id,key,notify,execute){
  let pending,closed=false;
  function cancel(reason='已取消'){
    if(!pending)return;
    const p=pending;pending=null;clearTimeout(p.timer);
    p.resolve({error:reason});
  }
  return {
    cancel(){closed=true;cancel()},
    ask(args,ids){
      if(closed)return Promise.resolve({error:"通话已结束"});
      if(!key||!args)return Promise.resolve({error:'未绑定灯具或指令不明确'});
      if(pending)return Promise.resolve({error:'正在等待网页确认'});
      return new Promise(resolve=>{
        const nonce=randomUUID();
        pending={nonce,args,ids,resolve,expires:Date.now()+45000,timer:setTimeout(()=>cancel('确认超时'),45000)};
        notify({type:'prompt',nonce,args});
      });
    },
    async answer(msg){
      const p=pending;
      if(!p||msg.id!==id||msg.nonce!==p.nonce)return;
      if(msg.type!=='approve'||Date.now()>=p.expires)return cancel();
      const expected=createHmac('sha256',key).update(JSON.stringify([id,p.nonce,p.args])).digest();
      const proof=Buffer.from(msg.key||'','hex');
      if(expected.length!==proof.length||!timingSafeEqual(expected,proof))return cancel('家庭密钥不正确');
      pending=null;clearTimeout(p.timer);
      try{p.resolve(await execute(p.args,p.ids))}catch{p.resolve({error:'未能确认设备状态 请检查家庭应用'})}
    }
  };
}
