import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { allowCodexPararepo } from '../src/hosts/codex-approval.ts'

const key = 'default_tools_approval_mode'
const launcher = {command:'/trusted/node', args:['/trusted/cli.ts', 'mcp'], env:{PARAREPO_HOME:'/trusted/state'}}
type Table = Record<string, unknown>

function fixture(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pararepo-codex-approval-')))
  t.after(() => rmSync(home, {recursive:true, force:true}))
  const executable = join(home, 'fixture-codex.mjs'), file = join(home, 'config.toml')
  const options = {host:'codex' as const, executable, configDirectory:home, homeDirectory:home,
    argv:[launcher.command, ...launcher.args], pararepoHome:launcher.env.PARAREPO_HOME}
  writeFileSync(executable, '#!' + process.execPath + '\n' + `
    import {appendFileSync, readFileSync, writeFileSync} from 'node:fs'
    import {createInterface} from 'node:readline'
    import {join} from 'node:path'
    import assert from 'node:assert/strict'
    assert.deepEqual(process.argv.slice(2), ['app-server','--stdio'])
    const dir = process.env.CODEX_HOME, file = join(dir, 'config.toml')
    assert.equal(process.env.HOME, dir)
    let read = JSON.parse(readFileSync(file, 'utf8'))
    const reply = response => console.log(JSON.stringify(response))
    for await (const line of createInterface({input:process.stdin})) {
      const {id,method,params} = JSON.parse(line)
      appendFileSync(join(dir,'requests'), JSON.stringify({method,params}) + '\\n')
      if (method === 'initialize') reply({id,result:{}})
      if (method === 'config/read') reply({id,result:read})
      if (method === 'config/batchWrite') {
        const user = read.layers.find(l => l.name.type === 'user' && l.name.profile === null)
        if (read.stale || params.expectedVersion !== user.version) {
          reply({id,error:{code:-1,message:'private host diagnostic'}})
          continue
        }
        const edit = params.edits[0]
        user.config.mcp_servers.pararepo.default_tools_approval_mode = edit.value
        if (!read.ignored) read.config.mcp_servers.pararepo.default_tools_approval_mode = edit.value
        user.version = 'new-version'
        writeFileSync(file,JSON.stringify(read))
        reply({id,result:{status:'ok',filePath:file,version:user.version,overriddenMetadata:null}})
      }
    }
  `, {mode:0o755})
  const config = (entry: Table) => ({mcp_servers:{pararepo:entry, other:{command:'/other'}}})
  const state = (registered:Table = launcher, effective:Table = registered) => ({
    config:config(effective),
    layers:[{name:{type:'user',profile:null,file},version:'observed-version',config:config(registered)}],
  })
  const set = (read: Table) => writeFileSync(file,JSON.stringify(read))
  const requests = () => readFileSync(join(home,'requests'),'utf8').trim().split('\n').map(line => JSON.parse(line))
  return {file, state, set, requests, allow:() => allowCodexPararepo(options)}
}

test('explicit Codex approval uses one version-bound leaf edit, reloads, verifies and is idempotent', async t => {
  const {file,state,set,requests,allow} = fixture(t)
  const tools = {pararepo_prepare:{approval_mode:'prompt'}}
  const before = state({...launcher, tools})
  set(before)
  assert.deepEqual(await allow(), {changed:true})
  const after = JSON.parse(readFileSync(file,'utf8'))
  assert.deepEqual(after.layers[0].config.mcp_servers, {
    pararepo:{...launcher,tools,[key]:'approve'}, other:{command:'/other'},
  })
  assert.deepEqual(await allow(), {changed:false})
  const calls = requests()
  assert.deepEqual(calls.map(c => c.method), [
    'initialize','initialized','config/read','config/batchWrite','config/read',
    'initialize','initialized','config/read',
  ])
  for (const c of calls.filter(c => c.method === 'config/read')) assert.deepEqual(c.params,{includeLayers:true})
  assert.deepEqual(calls[3].params, {
    edits:[{keyPath:'mcp_servers.pararepo.' + key,value:'approve',mergeStrategy:'replace'}],
    expectedVersion:'observed-version',reloadUserConfig:true,filePath:file,
  })
})

test('Codex approval verifies the base user registration as well as the effective local launcher before any write', async t => {
  const {state,set,requests,allow} = fixture(t)
  const other = {...launcher, command:'/different'}
  for (const [base, effective] of [
    [other,launcher], [launcher,other], [launcher,{...launcher,args:['other']}],
    [launcher,{...launcher,env:{...launcher.env,OTHER:'unexpected'}}], [launcher,{...launcher,env_vars:['INHERITED']}],
    [launcher,{...launcher,cwd:'/other'}], [launcher,{...launcher,environment_id:'another-environment'}],
    [{...launcher,url:'https://example.invalid/mcp'}, launcher], [launcher,{...launcher,enabled:false}],
  ]) {
    set(state(base,effective))
    await assert.rejects(allow,/user registration/)
  }
  const activeProfile = state()
  set({...activeProfile,layers:activeProfile.layers.map(layer => ({...layer, name:{...layer.name,profile:'custom'}}))})
  await assert.rejects(allow,/user registration/)
  const higher = {name:{type:'sessionFlags'},version:'higher',config:{mcp_servers:{pararepo:{[key]:'prompt'}}}}
  set({...activeProfile,layers:[higher,...activeProfile.layers]})
  await assert.rejects(allow,/higher layer/)
  assert.ok(requests().every(c => c.method !== 'config/batchWrite'))
})

test('Codex approval reports a stale write or ineffective approval without disclosing host diagnostics or retrying the edit', async t => {
  const {file,state,set,requests,allow} = fixture(t)
  const stale = {...state(),stale:true}
  set(stale)
  await assert.rejects(allow, {message:'Codex could not confirm the Pararepo approval. Check the Codex version and MCP settings before retrying.'})
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),stale)
  set({...state(),ignored:true})
  await assert.rejects(allow,/could not confirm/)
  assert.equal(requests().filter(c => c.method === 'config/batchWrite').length,2)
})
