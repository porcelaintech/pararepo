import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {approveProfile,digestBytes} from '../src/profile.ts';
import type {CheckSpec} from '../src/profile.ts';
import {runVerification,verifyReceipt,readReceipt,comparePerformance,renderDelivery} from '../src/evidence.ts';

const git=(cwd:string,...args:string[])=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
async function example(t:{after:(f:()=>Promise<void>)=>unknown},source:string,extra:Partial<CheckSpec>={}) {
  const root=await mkdtemp(join(tmpdir(),'pararepo-evidence-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const workspace=join(root,'application'),stateRoot=join(root,'state');
  await mkdir(workspace);
  git(workspace,'init','-q');
  await writeFile(join(workspace,'check.mjs'),source);
  const commit=()=>{git(workspace,'add','check.mjs');git(workspace,'-c','user.name=Checks','-c','user.email=checks@example.invalid','-c','commit.gpgsign=false','commit','-qm','Example');return git(workspace,'rev-parse','HEAD');};
  const pin=commit();
  const profile={id:'web',checks:[{id:'app',label:'Application check',stages:['fork','integration','artifact'] as CheckSpec['stages'],argv:[process.execPath,'check.mjs'],...extra}]};
  const profileDigest=await approveProfile(stateRoot,profile);
  const context={matrixRevision:'intent-1',sourceIds:{app:pin},environmentId:'isolated-local',inputDigest:digestBytes('')};
  return {root,stateRoot,workspace,profileDigest,context,commit};
}
test('pins the exact source; checks and artifact bytes are verified on recovery and reuse',async t=>{
  const x=await example(t,`import fs from 'node:fs'; fs.writeFileSync(process.env.PARAREPO_OUTPUT_DIR+'/example.html','<p>original</p>');`,{output:{path:'example.html',type:'html',label:'Example result'}});
  await writeFile(join(x.workspace,'check.mjs'),'process.exit(3)');
  const first=await runVerification({...x,stage:'fork'});
  assert.equal(first.status,'passed',first.checks[0]?.logDigests[1] ? await readFile(join(x.stateRoot,'verification','blobs',first.checks[0].logDigests[1]),'utf8') + JSON.stringify(first.checks[0].failure) : JSON.stringify(first));
  assert.equal(await readFile(first.checks[0].output!.path,'utf8'),'<p>original</p>');
  assert.match(renderDelivery(first),/Example result/);
  await verifyReceipt(x.stateRoot,first.id,{...x,stage:'fork'});
  const again=await runVerification({...x,stage:'integration'});
  assert.equal(again.checks[0].reusedFrom,first.id);
  await assert.rejects(verifyReceipt(x.stateRoot,first.id,{...x,stage:'fork',context:{...x.context,matrixRevision:'other'}}));
  await writeFile(first.checks[0].output!.path,'different');
  await assert.rejects(verifyReceipt(x.stateRoot,first.id,{...x,stage:'fork'}),/fingerprint mismatch/);
});
test('a failed process cannot self-report success or write the protected state',async t=>{
  const x=await example(t,`import fs from 'node:fs'; const path=process.argv[2]; try {fs.writeFileSync(path,'forged');process.exit(7);} catch {} console.log('{"passed":true}');process.exit(4);`);
  const profileDigest=await approveProfile(x.stateRoot,{id:'failed',checks:[{id:'fails',label:'Runtime result',stages:['integration'],argv:[process.execPath,'check.mjs',join(x.stateRoot,'injected')]}]});
  const result=await runVerification({...x,profileDigest,stage:'integration'});
  assert.equal(result.status,'failed',JSON.stringify(result));assert.equal(result.checks[0].exitCode,4);
  assert.equal((await readReceipt(x.stateRoot,result.id)).checks[0].exitCode,4);
  await assert.rejects(readFile(join(x.stateRoot,'injected')));
  await assert.rejects(verifyReceipt(x.stateRoot,result.id,{...x,profileDigest,stage:'integration'}));
  await assert.rejects(runVerification({...x,profileDigest:'f'.repeat(64),stage:'fork'}));
});
test('an approved source check reuses an unchanged input slice and issues a fresh context receipt', async t => {
  const x = await example(t, "if (process.argv[2] === 'fail') process.exit(1);", {
    sourceReuse: true, sourceInputs: ['check.mjs'],
  });
  const first = await runVerification({ ...x, stage: 'integration' });
  assert.equal(first.status, 'passed');
  await writeFile(join(x.workspace, 'layout.html'), 'layout only');
  git(x.workspace, 'add', 'layout.html');
  git(x.workspace, '-c', 'user.name=Checks', '-c', 'user.email=checks@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Layout');
  const context = { ...x.context, matrixRevision: 'release', environmentId: 'release-runner',
    sourceIds: { app: git(x.workspace, 'rev-parse', 'HEAD') } };
  const release = { ...x, context, stage: 'artifact' as const };
  const second = await runVerification(release);
  assert.equal(second.checks[0].reusedFrom, first.id);
  await verifyReceipt(x.stateRoot, second.id, release);
  await writeFile(join(x.workspace, 'check.mjs'), 'process.exit(42);');
  const changed = await runVerification({ ...release, context: { ...context, sourceIds: { app: x.commit() } } });
  assert.equal(changed.status, 'failed');
  assert.equal(changed.checks[0].exitCode, 42);
  assert.equal(changed.checks[0].reusedFrom, undefined);
});
test('a performance comparison binds real input bytes and a named timing boundary',async t=>{
  const program=(n:number)=>`import fs from 'node:fs'; if (fs.readFileSync(process.env.PARAREPO_INPUT_FILE,'utf8')!=='test fixture') process.exit(2);fs.writeFileSync(process.env.PARAREPO_OUTPUT_DIR+'/metric.json',JSON.stringify({name:'fixture duration',unit:'ms',value:${n}}));`;
  const x=await example(t,program(10),{metric:{name:'fixture duration',unit:'ms',path:'metric.json'}});
  const inputFile=join(x.root,'fixture');await writeFile(inputFile,'test fixture');
  const context={...x.context,inputDigest:digestBytes('test fixture')};
  const before=await runVerification({...x,inputFile,context,stage:'integration'});
  await writeFile(join(x.workspace,'check.mjs'),program(5));
  const after=await runVerification({...x,inputFile,context:{...context,sourceIds:{app:x.commit()}},stage:'integration'});
  assert.equal(comparePerformance(before,after,'app').changePercent,50);
  assert.throws(()=>comparePerformance(before,{...after,context:{...after.context,environmentId:'production'}},'app'));
  const altered=await runVerification({...x,inputFile,context:{...context,inputDigest:digestBytes('different')},stage:'integration'});
  assert.equal(altered.status,'blocked');
});

test('a requirement check can call the runtime npm launchers by name offline', async t => {
  const x = await example(t, `
    import { execFileSync } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    const pkg = { name: 'offline-example', version: '1.0.0', scripts: { check: 'node --version' } };
    writeFileSync('package.json', JSON.stringify(pkg));
    writeFileSync('package-lock.json', JSON.stringify({
      name: pkg.name, version: pkg.version, lockfileVersion: 3,
      packages: { '': { name: pkg.name, version: pkg.version } },
    }));
    execFileSync('npm', ['ci', '--offline', '--no-audit', '--no-fund'], { stdio: 'inherit' });
    execFileSync('npm', ['--offline', 'run', 'check'], { stdio: 'inherit' });
    execFileSync('npx', ['--version'], { stdio: 'inherit' });
  `);
  const receipt = await runVerification({ ...x, stage: 'fork' });
  const check = receipt.checks[0];
  const stderr = check.logDigests.length && await readFile(join(x.stateRoot, 'verification', 'blobs', check.logDigests[1]), 'utf8');
  assert.equal(check.status, 'passed', check.failure + '\n' + stderr);
});
