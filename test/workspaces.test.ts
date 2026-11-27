import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { discoverRepository, git, readRef } from '../src/git.ts'
import { acceptExternal, acceptIntegration, authorityState, createTaskWorkspace, getReceipt, initializeAuthority, materializeSubmittedMember, prepareIntegration, recoverAcceptance, retireWorkspace } from '../src/workspaces.ts'

function repo(t: TestContext, first = true) {
  const temp = mkdtempSync(join(tmpdir(),'pararepo-ws-test-'))
  t.after(()=>rmSync(temp,{recursive:true,force:true}))
  // realpath is intentional on macOS (/var is a symlink to /private/var).
  const path = join(temp,'repo'), workspaceRoot = join(temp,'copies')
  mkdirSync(path)
  git(path,['init','-q','-b','main'])
  git(path,['config','user.name','Case'])
  git(path,['config','user.email','case@example.invalid'])
  if (first) {
    for (const name of ['one','two','unrelated']) writeFileSync(join(path,name),name+'\n')
    git(path,['add','.']); git(path,['commit','-qm','seed'])
  }
  const base = readRef(path,'HEAD')
  initializeAuthority(path,{targetRef:'refs/heads/main',expectedBase:base})
  return { path,workspaceRoot,base }
}
function task(r: ReturnType<typeof repo>, id: string, file: string, content: string) {
  const w = createTaskWorkspace(r.path,{matrixId:id,base:r.base,workspaceRoot:r.workspaceRoot})
  writeFileSync(join(w.path,file),content)
  git(w.path,['add','--',file]);git(w.path,['commit','-qm','task'])
  return {matrixId:id,workspace:w.path,commit:readRef(w.path,'HEAD')!}
}
test('shared branch identity, batched checkout, original dirty state, receipts and clean retirement',async t=>{
  const r=repo(t),a=task(r,'first','one','1\n'),b=task(r,'second','two','2\n')
  const w=discoverRepository(a.workspace)!, original=discoverRepository(r.path)!
  assert.equal(w.commonDir,original.commonDir)
  writeFileSync(join(r.path,'unrelated'),'staged\n');git(r.path,['add','unrelated'])
  writeFileSync(join(r.path,'unrelated'),'modified\n');writeFileSync(join(r.path,'untracked'),'keep\n')
  const candidate=prepareIntegration(r.path,{...r,members:[a,b]})
  const input={base:r.base,candidate:candidate.commit,receiptId:'receipt-one',evidence:'verified-evidence-one'}
  const receipt=await acceptIntegration(r.path,input)
  assert.equal(readRef(r.path,'HEAD'),candidate.commit)
  assert.equal(authorityState(r.path)?.resources,candidate.commit)
  assert.equal(readFileSync(join(r.path,'one'),'utf8'),'1\n')
  assert.equal(readFileSync(join(r.path,'unrelated'),'utf8'),'modified\n')
  assert.equal(git(r.path,['show',':unrelated']),'staged')
  assert.equal(readFileSync(join(r.path,'untracked'),'utf8'),'keep\n')
  assert.deepEqual(await acceptIntegration(r.path,input),receipt)
  assert.deepEqual(await recoverAcceptance(r.path,{receiptId:input.receiptId}),receipt)
  assert.throws(()=>retireWorkspace(r.path,{workspace:a.workspace,acceptedCommit:candidate.commit,retainedRefs:['preview']}))
  retireWorkspace(r.path,{workspace:a.workspace,acceptedCommit:candidate.commit})
  assert.equal(existsSync(a.workspace),false)
  assert.deepEqual(getReceipt(r.path,input.receiptId),receipt)
})
test('protected authority accepts only the registered publication transaction', async t => {
  const r = repo(t);
  const member = task(r, 'guarded', 'one', 'accepted\n');
  const candidate = prepareIntegration(r.path, {...r, members:[member]});
  const {protectLocalPublication} = await import('../src/publication-protection.ts');
  const result = protectLocalPublication(r.path, 'refs/heads/main', r.base);
  assert.deepEqual(protectLocalPublication(r.path, 'refs/heads/main', r.base), result);
  assert.throws(() => git(r.path, ['update-ref', 'refs/heads/main', candidate.commit]), /Pararepo owns this target/);
  assert.equal(readRef(r.path, 'HEAD'), r.base);
  git(r.path, ['update-ref', 'refs/heads/other', member.commit]);
  const receipt = await acceptIntegration(r.path, {...r, candidate:candidate.commit,
    receiptId:'guarded-acceptance', evidence:'checked'});
  assert.equal(receipt.commit, candidate.commit);
  assert.equal(readRef(r.path, 'HEAD'), candidate.commit);
  assert.equal(readFileSync(join(r.path, 'one'), 'utf8'), 'accepted\n');
});

test('external change must be independently admitted, then stale candidates are rejected',async t=>{
  const r=repo(t), a=task(r,'first','one','1')
  const candidate=prepareIntegration(r.path,{...r,members:[a]})
  writeFileSync(join(r.path,'external'),'other');git(r.path,['add','external']);git(r.path,['commit','-qm','external'])
  const observed=readRef(r.path,'HEAD')!
  assert.equal(authorityState(r.path)?.base,r.base)
  await assert.rejects(acceptIntegration(r.path,{base:r.base,candidate:candidate.commit,receiptId:'old',evidence:'checked'}))
  const accepted=acceptExternal(r.path,{base:r.base,observed,receiptId:'external',evidence:'actual-check'})
  assert.equal(accepted.commit,observed)
  assert.equal(authorityState(r.path)?.resources,observed)
  assert.equal(readFileSync(join(r.path,'external'),'utf8'),'other')
  const rebased=prepareIntegration(r.path,{...r,base:observed,members:[a]})
  const final=await acceptIntegration(r.path,{base:observed,candidate:rebased.commit,receiptId:'rebased',evidence:'combination'})
  assert.equal(final.commit,readRef(r.path,'HEAD'))
})
test('first version accepts an initially unborn repository without fabricating a seed',async t=>{
  const r=repo(t,false)
  assert.equal(r.base,null)
  const a=task(r,'bootstrap','first-version','hello\n')
  assert.equal(readRef(r.path,'HEAD'),null)
  const c=prepareIntegration(r.path,{...r,members:[a]})
  await acceptIntegration(r.path,{base:null,candidate:c.commit,receiptId:'first',evidence:'first-proof'})
  assert.equal(readFileSync(join(r.path,'first-version'),'utf8'),'hello\n')
  assert.equal(readRef(r.path,'HEAD'),a.commit)
})
test('overlapping dirty files are preserved and acceptance waits',async t=>{
  const r=repo(t),a=task(r,'first','one','fixed\n'),c=prepareIntegration(r.path,{...r,members:[a]})
  writeFileSync(join(r.path,'one'),'uncommitted\n')
  await assert.rejects(acceptIntegration(r.path,{base:r.base,candidate:c.commit,receiptId:'id',evidence:'check'}),{code:'checkout_has_changes'})
  assert.equal(readFileSync(join(r.path,'one'),'utf8'),'uncommitted\n')
  assert.equal(authorityState(r.path)?.base,r.base)
})

test('crash after advancing file view resumes from durable pending journal',async t=>{
  const r=repo(t), a=task(r,'first','one','done\n')
  const c=prepareIntegration(r.path,{...r,members:[a]})
  const input={base:r.base,candidate:c.commit,receiptId:'crashed',evidence:'actual-check'}
  const {spawnSync}=await import('node:child_process')
  const moduleUrl=new URL('../src/workspaces.ts',import.meta.url).href
  const child=spawnSync(process.execPath,['--input-type=module','-e',`import {acceptIntegration} from ${JSON.stringify(moduleUrl)};await acceptIntegration(process.argv[1],{...JSON.parse(process.argv[2]),onCheckpoint:phase=>{if(phase==='index_prepared') process.exit(59)}})`,r.path,JSON.stringify(input)],{encoding:'utf8'})
  assert.equal(child.status,59,child.stderr)
  assert.equal(readRef(r.path,'HEAD'),r.base)
  assert.equal(getReceipt(r.path,input.receiptId),null)
  assert.equal(readFileSync(join(r.path,'one'),'utf8'),'done\n')
  const recovered=await recoverAcceptance(r.path,{receiptId:input.receiptId})
  assert.equal(recovered.commit,c.commit)
  assert.equal(readRef(r.path,'HEAD'),c.commit)
  assert.equal(git(r.path,['status','--porcelain']),'')
})
test('simultaneous competing publications cannot both advance the authority',async t=>{
  const r=repo(t), a=task(r,'first','one','first'), b=task(r,'second','two','second')
  const x=prepareIntegration(r.path,{...r,members:[a]}), y=prepareIntegration(r.path,{...r,members:[b]})
  const results=await Promise.allSettled([x,y].map((c,i)=>acceptIntegration(r.path,{base:r.base,candidate:c.commit,evidence:'check'+i,receiptId:'race'+i})))
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  const state=authorityState(r.path)!
  assert.equal(state.base,state.resources)
  assert.equal(state.base,readRef(r.path,'HEAD'))
})

test('a submitted source can be fetched and integrated from a second machine without trusting its paths',async t=>{
  const authority=repo(t)
  const second=join(authority.workspaceRoot,'second-machine')
  mkdirSync(authority.workspaceRoot,{recursive:true})
  git(authority.path,['clone','--local',authority.path,second])
  git(second,['config','user.name','Second']);git(second,['config','user.email','second@example.invalid'])
  initializeAuthority(second,{targetRef:'refs/heads/main',expectedBase:authority.base})
  const worker={...authority,path:second,workspaceRoot:join(authority.workspaceRoot,'worker-copies')}
  const m=task(worker,'remote-matrix','one','remote change')
  git(authority.path,['fetch','--no-tags','--',second,'refs/heads/'+discoverRepository(m.workspace)!.branchRef!.slice('refs/heads/'.length)])
  const localMember=materializeSubmittedMember(authority.path,{
    matrixId:m.matrixId,base:authority.base,commit:m.commit,workspaceRoot:authority.workspaceRoot,
  })
  assert.notEqual(localMember.workspace,m.workspace)
  const c=prepareIntegration(authority.path,{...authority,members:[localMember]})
  await acceptIntegration(authority.path,{base:authority.base,candidate:c.commit,evidence:'verified-across-hosts',receiptId:'remote'})
  assert.equal(readFileSync(join(authority.path,'one'),'utf8'),'remote change')
})
