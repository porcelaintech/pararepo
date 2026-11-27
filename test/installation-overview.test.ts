import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {LocalRuntime} from '../src/local.ts'
import {canonical,digestBytes} from '../src/profile.ts'
import {decodeOverview} from '../ui/src/overview.ts'

test('only the archive with the verified installation gets its frozen task revisions and excluded work',t=>{
  const home=mkdtempSync(join(tmpdir(),'installation-scope-'))
  const rt=new LocalRuntime(home)
  t.after(()=>{rt.close();rmSync(home,{recursive:true,force:true})})
  const repo=rt.store.registerRepo({name:'Product',authority:'product',observedHead:'source'})
  const m=rt.store.createMatrix({id:'local-install',title:'安装',target:'release',repoIds:[repo.id]})
  const sources={[repo.id]:'source'},release='first',frozen=digestBytes('frozen')
  const included={matrixId:'editor',revision:1,title:'编辑器'}
  const excluded={matrixId:'sidebar',revision:2,title:'侧栏'}
  const proof={
    releaseId:release,releaseDigest:frozen,matrixId:m.id,revision:m.revision,sources,
    observedAt:'2026-11-21T12:00:00Z',dmgSha256:digestBytes('dmg'),manifestSha256:digestBytes('inventory'),
    coverage:{[repo.id]:{head:'source',received:[{...included,source:'s1'}],excluded:[{...excluded,stage:'developing'}]}},
    applicationPath:'/private/application',service:{origin:'http://private-service'},
  }
  const artifact=digestBytes(canonical([frozen,repo.id]))
  const bytes=canonical(proof),id=digestBytes(bytes),dir=join(rt.home,'releases','records',release)
  mkdirSync(dir,{recursive:true})
  writeFileSync(join(dir,'installed.ref'),id)
  writeFileSync(join(dir,'frozen.ref'),frozen)
  const path=join(dir,id+'.json')
  writeFileSync(path,bytes)
  rt.store.recordReleaseArtifacts({matrixId:m.id,revision:1,artifacts:[{id:artifact,repoId:repo.id,label:'0.1.2',source:'source',evidenceId:frozen}]})
  rt.store.recordArtifact({id:'older',repoId:repo.id,label:'0.1.2',source:'source',evidenceId:'source-only'})
  rt.store.closeMatrix({matrixId:m.id,revision:1,delivery:{evidenceId:id,sources,summary:'安装核验',outputs:[{kind:'file',label:'回执',reference:path}]}})
  const archives=()=>decodeOverview(rt.overview()).artifacts
  assert.equal(archives().find(a=>a.id==='older')?.installation,undefined)
  const expected={evidenceId:id,observedAt:proof.observedAt,dmgSha256:proof.dmgSha256,manifestSha256:proof.manifestSha256,
    received:[included],excluded:[excluded]}
  assert.deepEqual(archives().find(a=>a.id===artifact)?.installation,expected)
  assert.equal(JSON.stringify(archives()).includes('/private/application'),false)
  const data=rt.overview()
  assert.equal(decodeOverview({...data,artifacts:[{...data.artifacts[0],installation:{...expected,excluded:null}}]}).artifacts[0].installation,undefined)
  writeFileSync(join(dir,'frozen.ref'),digestBytes('other'))
  assert.equal(archives().find(a=>a.id===artifact)?.installation,undefined)
  writeFileSync(join(dir,'frozen.ref'),frozen)
  writeFileSync(path,bytes.replace('编辑器','其他'))
  assert.equal(archives().find(a=>a.id===artifact)?.installation,undefined)
})
