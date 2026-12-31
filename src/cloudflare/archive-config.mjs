import {readFileSync,writeFileSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';

// Keep resource IDs outside the checkout. Use the normal config unless explicitly enabled.
export function withConfig(src,dir,run) {
  if (!process.argv.includes('--archive')) return run('wrangler.jsonc');
  const config=JSON.parse(readFileSync(join(src,'wrangler.jsonc'),'utf8'));
  const target=JSON.parse(readFileSync(join(dir,'archive.json'),'utf8'));
  const validName=s=>typeof s==='string' && /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(s);
  if (target.type==='d1' && validName(target.name) &&
      typeof target.id==='string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(target.id)) {
    config.d1_databases=[{binding:'CHAT_DB',database_id:target.id,database_name:target.name}];
  } else if (target.type==='r2' && validName(target.name)) {
    config.r2_buckets=[{binding:'CHAT_BUCKET',bucket_name:target.name}];
  } else throw Error('Expected an existing D1 database or R2 bucket in archive.json');
  const file=join(src,'.wrangler-'+randomUUID()+'.jsonc');
  writeFileSync(file,JSON.stringify(config),{mode:0o600,flag:'wx'});
  try {return run(file)} finally {unlinkSync(file)}
}
