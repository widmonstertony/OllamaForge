// One encrypted snapshot per approved model. Never accept SQL, paths or free-form keys.
export function backend(env) {
  if (env.CHAT_DB && env.CHAT_BUCKET) return null;
  return env.CHAT_DB ? 'D1' : env.CHAT_BUCKET ? 'R2' : null;
}

export async function archive(env, body, models, reply) {
  const fail=(status,message)=>reply({error:{message}},status);
  const kind=backend(env);
  if (!kind) return fail(404,'未开启备份');
  const {action,model,box}=body||{};
  if (!models.includes(model) || !['save','read','delete'].includes(action) ||
      Object.keys(body).some(k=>!['action','model','box'].includes(k)) ||
      (action==='save' ? typeof box!=='string'||!/^v1\.[A-Za-z0-9+/]{16}\.[A-Za-z0-9+/]{24,31996}={0,2}$/.test(box)
        : box!==undefined)) return fail(400,'备份格式无效');
  const slot='forge-v1-'+model.replace(/[^a-z0-9.-]/g,'_');
  let result;
  try {
    if (kind==='D1') {
      const db=env.CHAT_DB;
      await db.prepare('CREATE TABLE IF NOT EXISTS forge_snapshots (slot TEXT PRIMARY KEY, box TEXT NOT NULL)').run();
      if (action==='save') {
        await db.prepare('INSERT OR REPLACE INTO forge_snapshots (slot, box) VALUES (?, ?)').bind(slot,box).run();
      } else if (action==='delete') {
        await db.prepare('DELETE FROM forge_snapshots WHERE slot = ?').bind(slot).run();
      } else {
        result=await db.prepare('SELECT box FROM forge_snapshots WHERE slot = ?').bind(slot).first('box');
      }
    } else {
      const bucket=env.CHAT_BUCKET;
      if (action==='save') await bucket.put(slot,box);
      else if (action==='delete') await bucket.delete(slot);
      else {
        const obj=await bucket.get(slot);
        if (obj && obj.size>32768) throw Error('Oversized archive');
        result=await obj?.text();
      }
    }
    if (action==='read' && !result) return fail(404,'这个模型还没有备份');
    return reply(action==='read' ? {box:result} : {ok:true});
  } catch {
    return fail(503,'备份存储暂不可用　请检查绑定与用量');
  }
}
