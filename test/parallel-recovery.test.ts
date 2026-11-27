import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { LocalRuntime } from '../src/local.ts'
import { git } from '../src/git.ts'
import { decodeOverview, workspaceSections } from '../ui/src/overview.ts'

test('a native stop resumes every outstanding requirement once per progress state and respects waits and interrupts', async t => {
  const dir = mkdtempSync(join(tmpdir(),'parallel-stop-'))
  t.after(() => rmSync(dir,{recursive:true,force:true}))
  const state = join(dir,'state')
  const rt = new LocalRuntime(state)
  t.after(() => rt.close())
  const session = 'codex:original'
  const hook = (event:string, extra = {}) => {
    const data = {hook_event_name:event, session_id:'original', turn_id:'prompt', cwd:dir, ...extra}
    const result = execFileSync(process.execPath,['src/cli.ts','hook','codex'],{
      env:{...process.env,PARAREPO_HOME:state,HOME:dir}, input:JSON.stringify(data), encoding:'utf8',stdio:['pipe','pipe','pipe'],
    })
    return result ? JSON.parse(result) : {}
  }
  const {SessionDiscovery} = await import('../src/discovery.ts')
  const sessions = new SessionDiscovery(state)
  sessions.install()
  sessions.close()
  hook('UserPromptSubmit')
  for (const id of ['earlier','current','wait']) rt.store.createMatrix({id,title:id,sessionId:session,target:'research',repoIds:[]})
  rt.store.recordActivity({matrixId:'wait',revision:1,sessionId:session,promptSequence:1,state:'awaiting_user',question:'Which output?'})
  const first = hook('Stop')
  assert.equal(first.decision,'block')
  assert.match(first.reason,/"matrixId":"earlier"/)
  assert.match(first.reason,/"matrixId":"current"/)
  assert.doesNotMatch(first.reason,/"matrixId":"wait"/)
  rt.store.recordStage({matrixId:'earlier',revision:1,stage:'validating'})
  assert.equal(hook('Stop',{stop_hook_active:true}).decision,'block')
  assert.equal(hook('Stop',{stop_hook_active:true}).decision,undefined)
  hook('UserPromptSubmit',{turn_id:'second'})
  assert.equal(hook('Stop',{turn_id:'second',interrupted:true}).decision,undefined)
})

test('merged branch provenance needs its own receipt and a dirty fork stays in development', async t => {
  const dir = mkdtempSync(join(tmpdir(),'parallel-audit-'))
  t.after(() => rmSync(dir,{recursive:true,force:true}))
  const repo = join(dir,'repo')
  mkdirSync(repo)
  git(repo,['init','-b','main'])
  git(repo,['config','user.name','Fixture'])
  git(repo,['config','user.email','fixture@example.invalid'])
  writeFileSync(join(repo,'a.txt'),'first')
  git(repo,['add','.'])
  git(repo,['commit','-m','initial'])
  const rt = new LocalRuntime(join(dir,'state'))
  t.after(() => rt.close())
  const {matrix,workspaces:[b]} = await rt.begin({id:'task',title:'task',repoPaths:[repo],sessionId:'codex:test'})
  writeFileSync(join(b.path,'a.txt'),'second')
  git(b.path,['commit','-am','feature'])
  const source = git(b.path,['rev-parse','HEAD'])
  rt.writeJournal('submitted-source:' + matrix.digest + ':' + b.repoId,source)
  assert.equal(rt.repositoryAudit(b.repoId).tasks[0].sourceInRepo,false)
  git(repo,['merge','--ff-only',source])
  rt.store.observeHead({repoId:b.repoId,head:source,expectedObserved:b.base})
  rt.store.trustObserved({repoId:b.repoId,head:source,expectedTrusted:b.base,evidence:'fixture-proof'})
  const sections = () => {
    const view = decodeOverview(rt.overview())
    return workspaceSections(view.repos[0],view.matrices)
  }
  assert.deepEqual(sections().pendingReceipts.map(m=>m.id),['task'])
  assert.equal(sections().latest.length,0)
  assert.equal(sections().development.length,0)
  writeFileSync(join(b.path,'more.txt'),'unfinished')
  assert.equal(rt.repositoryAudit(b.repoId).tasks[0].dirty,true)
  assert.deepEqual(sections().development.map(m=>m.id),['task'])
})
