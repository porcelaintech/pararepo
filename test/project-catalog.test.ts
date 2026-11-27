import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {mkdtempSync, mkdirSync, readFileSync, writeFileSync,existsSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {ProjectCatalog} from '../src/project-catalog.ts';
import {inspectRepoFolder,selectRepoFiles,initializeSelected} from '../src/repo-creation.ts';

test('one repository can appear in multiple products, with independent idempotent membership',()=>{
 const db=new DatabaseSync(':memory:'), catalog=new ProjectCatalog(db);
 try{
   const available=new Set(['web','api','seen']);
   const a=catalog.create('平行工作台',['web','api'],available);
   const b=catalog.create('另一个产品',[],available);
   catalog.add(b.id,['api','seen'],available);catalog.add(b.id,['api'],available);
   assert.deepEqual(catalog.list().find(p=>p.id===a.id)?.repoIds,['api','web']);
   assert.deepEqual(catalog.list().find(p=>p.id===b.id)?.repoIds,['api','seen']);
   catalog.resolveObserved('seen','api');
   assert.deepEqual(catalog.list().find(p=>p.id===b.id)?.repoIds,['api']);
   assert.throws(()=>catalog.create('平行工作台',[],available));assert.throws(()=>catalog.add(b.id,['other'],available));
 }finally{db.close()}
});
test('a first version contains precisely the selected works, leaving other bytes intact',()=>{
 const root=mkdtempSync(join(tmpdir(),'pararepo-project-files-'));
 try{
   mkdirSync(join(root,'作品'));writeFileSync(join(root,'作品','动画.csv'),'frame,x\n1,2\n');writeFileSync(join(root,'播放器.html'),'<title>动画</title>');writeFileSync(join(root,'草稿.txt'),'原件');
   const draft=selectRepoFiles(inspectRepoFolder(root),['作品/动画.csv','播放器.html','草稿.txt']);
   initializeSelected(draft,['作品/动画.csv','播放器.html']);
   const git=(args:string[])=>execFileSync('git',['-c','core.quotePath=false','-C',root,...args],{encoding:'utf8'}).trim();
   assert.deepEqual(git(['ls-tree','-r','--name-only','HEAD']).split('\n').sort(),['作品/动画.csv','播放器.html'].sort());
   assert.equal(git(['status','--porcelain']),'?? 草稿.txt');
   assert.equal(readFileSync(join(root,'草稿.txt'),'utf8'),'原件');assert.equal(inspectRepoFolder(root).kind,'existing');
 }finally{rmSync(root,{recursive:true,force:true});}
});
test('changed file requires new selection and an empty project starts without a fake commit',()=>{
 const root=mkdtempSync(join(tmpdir(),'pararepo-project-scope-'));
 try{
  writeFileSync(join(root,'art.csv'),'before');const d=selectRepoFiles(inspectRepoFolder(root),['art.csv']);
  writeFileSync(join(root,'art.csv'),'different bytes');assert.throws(()=>initializeSelected(d,['art.csv']));assert.equal(existsSync(join(root,'.git')),false);
  rmSync(join(root,'art.csv'));const empty=inspectRepoFolder(root);assert.equal(empty.kind,'empty');
  initializeSelected(empty,[]);assert.equal(inspectRepoFolder(root).kind,'existing');
 }finally{rmSync(root,{recursive:true,force:true});}
});
