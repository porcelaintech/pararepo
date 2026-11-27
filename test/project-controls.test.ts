import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {LocalRuntime} from '../src/local.ts';
import {localProjectControls} from '../src/project-controls.ts';

test('confirmed file import attaches one authority and survives reopening the catalog',async()=>{
 const tmp=mkdtempSync(join(tmpdir(),'pararepo-gallery-'));
 const files=join(tmp,'animation'),home=join(tmp,'home');mkdirSync(files);writeFileSync(join(files,'index.html'),'<h1>Pelican</h1>');writeFileSync(join(files,'frames.csv'),'frame\n1');writeFileSync(join(files,'draft'),'keep');
 let rt=new LocalRuntime(home);
 try{
  const run=localProjectControls(rt,async()=>new Set(rt.overview().repos.map(r=>String(r.id))),{folder:async()=>files,files:async()=>['index.html','frames.csv','draft']});
  const group=await run('create',{id:'group-a',name:'动画',repoIds:[]}) as {id:string};
  const draft=await run('choose-folder',{}) as {token:string;kind:string};assert.equal(draft.kind,'files');
  await run('choose-files',{token:draft.token});
  const opts={token:draft.token,projectId:group.id,paths:['frames.csv','index.html']};
  const repo=await run('confirm-repo',opts) as {repoId:string;source:string};
  assert.match(repo.source,/^[0-9a-f]{40,64}$/);assert.deepEqual(await run('confirm-repo',opts),repo);
  await run('create',{id:'group-b',name:'播放器',repoIds:[]});await run('add',{projectId:'group-b',repoIds:[repo.repoId]});
  rt.close();rt=new LocalRuntime(home);
  assert.equal(rt.overview().repos.length,1);assert.ok(rt.catalog.list().every(p=>p.repoIds.join()===repo.repoId));assert.equal(readFileSync(join(files,'draft'),'utf8'),'keep');
 }finally{rt.close();rmSync(tmp,{recursive:true,force:true});}
});
