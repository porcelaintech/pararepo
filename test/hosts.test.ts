import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { hostHookFile, installHostHooks, runHostHook, uninstallHostHooks } from '../src/hosts/index.ts'
import type { HostBridge, HostName } from '../src/hosts/index.ts'

function fixture(t: { after: (fn: () => void) => unknown }) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'pararepo-hook-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const repositoryPath = join(base, 'original')
  const worktreePath = join(base, 'task')
  mkdirSync(repositoryPath); mkdirSync(worktreePath)
  writeFileSync(join(repositoryPath, 'keep'), 'uncommitted')
  const bridge: HostBridge = {
    lookup: async () => [{matrixId:'m-1', repositoryPath, worktreePath}],
  }
  const invoke = (host: HostName, name: string, extra: Record<string, unknown>={}, adapter=bridge) =>
    runHostHook(host, {cwd:repositoryPath,session_id:'s-1',hook_event_name:name,...extra}, adapter)
  return {base, repositoryPath, worktreePath, invoke, bridge}
}

test('both native JSON configurations install idempotently, preserve unrelated settings and uninstall reversibly', t => {
  const {base} = fixture(t)
  for (const host of ['codex', 'claude'] as const) {
    const options = {host,configDirectory:base,command:"'/trusted/bin/node' '/trusted/pararepo/cli.ts' hook " + host}
    const file=hostHookFile(options)
    const original = {hooks:{Stop:[{hooks:[{type:'command',command:'unchanged'}]}]}, example:{unchanged:true}}
    writeFileSync(file,JSON.stringify(original))
    assert.equal(installHostHooks(options).changed,true)
    assert.equal(installHostHooks(options).changed,false)
    assert.equal(JSON.parse(readFileSync(file,'utf8')).hooks.Stop.length,2)
    assert.equal(uninstallHostHooks(options).changed,true)
    assert.equal(uninstallHostHooks(options).changed,false)
    assert.deepEqual(JSON.parse(readFileSync(file,'utf8')), original)
    writeFileSync(file,'INVALID')
    assert.throws(() => installHostHooks(options))
    assert.equal(readFileSync(file,'utf8'),'INVALID')
  }
})

test('the observer never authorizes or vetoes a host tool, and ignores unrelated tool calls',async t=>{
  const {invoke,bridge,repositoryPath}=fixture(t)
  for(const host of ['codex','claude','deepseek','adapter.pi'] as const){
    const unavailable:HostBridge={...bridge,register:async()=>{throw Error('unavailable')},lookup:async()=>{throw Error('unavailable')}}
    for(const tool of ['mcp__reui__get_component','Bash','apply_patch','Write','Read','other-provider']){
      const result=await invoke(host,'PreToolUse',{tool_name:tool,tool_input:{file_path:join(repositoryPath,'keep')}},unavailable)
      assert.deepEqual(result,{code:0})
      assert.deepEqual(await runHostHook(host,{hook_event_name:'PreToolUse',tool_name:tool},unavailable),{code:0})
      assert.deepEqual(await invoke(host,'PostToolUse',{tool_name:tool,turn_id:'turn'},unavailable),{code:0})
      assert.deepEqual(await runHostHook(host,{hook_event_name:'PostToolUse',tool_name:tool},unavailable),{code:0})
    }
  }
})
test('only Pararepo operations are subject to its identity checks',async t=>{
  const {invoke,bridge}=fixture(t)
  const request={tool_name:'mcp__pararepo__pararepo_begin',tool_input:{sessionId:'other'}}
  assert.match(JSON.stringify(await invoke('codex','PreToolUse',request)),/deny/)
  assert.match(JSON.stringify(await invoke('claude','PreToolUse',{...request,tool_input:{}},{...bridge,register:async()=>{throw Error('unavailable')}})),/deny/)
  assert.deepEqual(await invoke('codex','PreToolUse',{...request,tool_input:{sessionId:'s-1'}}),{code:0})
})
test('only explicit file targets reach post-edit observation; observation failure leaves the host outcome intact',async t=>{
  const {invoke,bridge,repositoryPath}=fixture(t)
  const seen:unknown[]=[]
  const adapter:HostBridge={...bridge,register:async(_c,m)=>{seen.push(m);return {sessionToken:'example',eligibleForNew:true,preexisting:false}}}
  const file=join(repositoryPath,'keep')
  assert.deepEqual(await invoke('claude','PostToolUse',{tool_name:'Write',tool_input:{file_path:file,content:'sensitive draft'}},adapter),{code:0})
  assert.deepEqual(seen,[{event:'PostToolUse',toolKind:'edit',targetPaths:[file]}])
  await invoke('codex','PostToolUse',{tool_name:'mcp__reui__get_component',tool_input:{name:'tree'}},adapter)
  assert.equal(seen.length,1)
  assert.deepEqual(await invoke('codex','PostToolUse',{tool_name:'Edit',tool_input:{file_path:file}},{...adapter,register:async()=>{throw Error('busy')}}),{code:0})
  assert.match(JSON.stringify(await invoke('codex','SessionStart')),/m-1/)
})
test('the native prompt registers clear new outcomes before source inspection', async t => {
  const {invoke, bridge} = fixture(t)
  for (const host of ['codex', 'claude', 'deepseek'] as const) {
    const result = await invoke(host, 'UserPromptSubmit', {turn_id:'new-outcome'}, {
      ...bridge,
      register: async () => ({sessionToken:'example', eligibleForNew:true, preexisting:false}),
    })
    const output = result.stdout?.hookSpecificOutput as { hookEventName: string; additionalContext: string }
    assert.equal(output.hookEventName, 'UserPromptSubmit')
    assert.match(output.additionalContext, /host and user control tool, sandbox and network permissions/)
    assert.match(output.additionalContext, /goal and repository are already clear[^\n]*call pararepo_begin before any source inspection/)
    assert.match(output.additionalContext, /Wait for successful registration[^\n]*read-only investigations too: register those with target=research/)
    assert.match(output.additionalContext, /goal or repository is unclear[^\n]*limit pre-registration investigation[^\n]*pararepo_clarify/)
    assert.match(output.additionalContext, /Preserve pre-installation work/)
    assert.match(output.additionalContext, /resuming an existing Matrix[^\n]*pararepo_activity/)
  }
})

test('upgrading legacy matchers enables activity observations and preserves other hooks',t=>{
  const {base}=fixture(t)
  const opts={host:'codex' as const,configDirectory:base,command:'fixture-observer'}
  const legacy={hooks:[{type:'command',command:opts.command,statusMessage:'Pararepo workspace contract',timeout:15}]}
  const other={hooks:[{type:'command',command:'native-user-rule'}]}
  const file=hostHookFile(opts)
  writeFileSync(file,JSON.stringify({hooks:{PreToolUse:[other,legacy],
    PostToolUse:[other,{...legacy,matcher:'^(Edit|Write|MultiEdit|NotebookEdit|apply_patch)$'}]}}))
  assert.equal(installHostHooks(opts).changed,true)
  const installed=JSON.parse(readFileSync(file,'utf8')).hooks
  assert.deepEqual(installed.PreToolUse[0],other)
  assert.deepEqual(installed.PostToolUse[0],other)
  const pre=new RegExp(installed.PreToolUse[1].matcher)
  assert.equal(pre.test('mcp__pararepo__pararepo_begin'),true)
  assert.equal(pre.test('mcp__reui__get_component'),false)
  assert.equal(installed.PostToolUse[1].matcher,undefined)
  assert.equal(installed.PostToolUse.length,2)
  assert.equal(installHostHooks(opts).changed,false)
  uninstallHostHooks(opts)
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),{hooks:{PreToolUse:[other],PostToolUse:[other]}})
})

test('dashboard host manager verifies configuration and authenticated calls separately, preserves foreign registrations', async t => {
  const {createHostManager}=await import('../src/hosts/manager.ts')
  const {base}=fixture(t)
  const codex=['/opt/homebrew/bin/codex','/usr/local/bin/codex','/usr/bin/codex'].find(existsSync)??join(base,'missing-codex')
  const claude=[join(homedir(),'.local/bin/claude'),'/usr/local/bin/claude','/usr/bin/claude'].find(existsSync)??join(base,'missing-claude')
  if(!existsSync(codex) && !existsSync(claude)){t.skip('No installed native Agent for isolated configuration verification');return}
  const cliPath=join(base,'Pararepo test installation.ts')
  writeFileSync(cliPath,'// The native MCP registration is inspected without running the server.\n')
  const options={home:base,stateRoot:join(base,'local state'),cliPath,nodePath:process.execPath,
    hostPaths:{codex,claude,deepseek:join(base,'not-installed')}}
  const manager=createHostManager(options)
  assert.equal((await manager.list()).hosts.find(h=>h.id==='deepseek')?.status,'not_installed')
  for(const id of ['codex','claude'] as const){
    if(!existsSync(options.hostPaths[id]))continue
    assert.equal((await manager.list()).hosts.find(h=>h.id===id)?.status,'available')
    assert.equal((await manager.connect(id)).status,'awaiting_host')
    assert.equal((await manager.connect(id)).status,'awaiting_host')
    manager.observeHandshake(id)
    assert.equal((await manager.list()).hosts.find(h=>h.id===id)?.status,'connected')
    assert.equal((await manager.disconnect(id)).status,'available')
  }
  await assert.rejects(()=>manager.connect(base),/Unknown local Agent/)
  if(existsSync(claude)){
    const options={host:'claude' as const,configDirectory:join(base,'.claude'),command:'unused'}
    const settings=hostHookFile(options)
    writeFileSync(settings,JSON.stringify({hooks:{PreToolUse:[{hooks:[{type:'command',statusMessage:'Pararepo workspace contract',command:'existing-other-install'}]}]}}))
    assert.equal((await manager.list()).hosts.find(h=>h.id==='claude')?.status,'conflict')
    await assert.rejects(()=>manager.connect('claude'))
    assert.match(readFileSync(settings,'utf8'),/existing-other-install/)
    writeFileSync(settings,'{}')
    // An installation collision in the atomic hooks writer occurs after the MCP registration:
    // the manager must undo only the newly added server and preserve this other writer's lock.
    writeFileSync(settings+'.pararepo.lock','busy')
    await assert.rejects(()=>manager.connect('claude'))
    assert.equal((await manager.list()).hosts.find(h=>h.id==='claude')?.status,'available')
    assert.equal(readFileSync(settings+'.pararepo.lock','utf8'),'busy')
  }
})

test('authenticated activity does not invoke the configuration CLI and cannot certify a conflicting registration', async t=>{
  const {createHostManager}=await import('../src/hosts/manager.ts')
  const {base}=fixture(t)
  const executable=join(base,'codex'), probed=join(base,'probed')
  mkdirSync(join(base,'.codex'))
  writeFileSync(executable,'#!/bin/sh\ntouch "'+probed+'"\nexit 1\n',{mode:0o755})
  const manager=createHostManager({home:base,stateRoot:join(base,'state'),cliPath:executable,nodePath:process.execPath,
    hostPaths:{codex:executable,claude:undefined,deepseek:undefined}})
  manager.observeHandshake('codex')
  assert.equal(existsSync(probed),false)
  const host=(await manager.list()).hosts.find(agent=>agent.id==='codex')
  assert.equal(host?.status,'conflict')
  assert.equal(host?.connected,false)
  assert.equal(existsSync(probed),true)
})

test('old Stop subscriptions and interrupted turns leave normal replies to the host', async t=>{
  const {invoke}=fixture(t)
  for (const host of ['codex','claude','deepseek'] as const) {
    assert.deepEqual(await invoke(host,'Stop'),{code:0})
    assert.deepEqual(await invoke(host,'Stop',{interrupted:true}),{code:0})
  }
  let ended = false
  assert.deepEqual(await invoke('codex','Stop',{},{
    lookup:async()=>[],
    continueBeforeStop:async()=>{ throw Error('temporary observer failure') },
    register:async()=>{
      ended = true
      return {sessionToken:'fixture',eligibleForNew:true,preexisting:false}
    },
  }),{code:0})
  assert.equal(ended,true)
})

test('a local repository sighting records external progress without promoting the observed commit',async t=>{
  const {LocalRuntime}=await import('../src/local.ts')
  const {git}=await import('../src/git.ts')
  const {base,repositoryPath}=fixture(t)
  const rt=new LocalRuntime(join(base,'state'))
  try {
    const change=(text:string)=>{
      writeFileSync(join(repositoryPath,'page.txt'),text)
      git(repositoryPath,['add','--','page.txt'])
      git(repositoryPath,['-c','user.name=Test','-c','user.email=test@localhost','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null','commit','-m',text])
      return git(repositoryPath,['rev-parse','HEAD'])
    }
    git(repositoryPath,['init','-q','--template=','-b','main'])
    const first=change('first');const repo=await rt.attach(repositoryPath);
    const second=change('next');rt.sight(repositoryPath)
    assert.equal(rt.store.getRepo(repo.id).observedHead,second)
    assert.equal(rt.store.getRepo(repo.id).trustedHead,first)
  } finally {rt.close()}
})

test('Codex connection settings inspect only Pararepo and call receipts do not start Codex', async t => {
  const {createHostManager}=await import('../src/hosts/manager.ts')
  const {base}=fixture(t)
  const configDirectory=join(base,'.codex')
  const executable=join(base,'codex')
  const cliPath=join(base,'cli.ts')
  const stateRoot=join(base,'state')
  const calls=join(configDirectory,'calls')
  const entry=join(configDirectory,'entry.json')
  mkdirSync(configDirectory)
  writeFileSync(cliPath,'')
  writeFileSync(executable,`#!/bin/sh
printf '%s\\n' "$*" >> "$CODEX_HOME/calls"
[ "$*" = 'mcp get pararepo --json' ] || exit 75
if [ -e "$CODEX_HOME/read-error" ]; then
  printf '%s\\n' 'Error: Could not load Codex configuration.' >&2
  exit 1
fi
if [ ! -e "$CODEX_HOME/entry.json" ]; then
  printf '%s\\n' "Error: No MCP server named 'pararepo' found." >&2
  exit 1
fi
cat "$CODEX_HOME/entry.json"
`,{mode:0o700})
  const nodePath=realpathSync(process.execPath)
  const manager=createHostManager({home:base,stateRoot,cliPath,nodePath,
    hostPaths:{codex:executable,claude:join(base,'missing'),deepseek:join(base,'missing')}})
  const codex=async()=>(await manager.list()).hosts.find(h=>h.id==='codex')!
  assert.equal((await codex()).status,'available')
  const registration={name:'pararepo',enabled:true,transport:{
    type:'stdio',command:nodePath,args:[cliPath,'mcp'],env:{PARAREPO_HOME:stateRoot}}}
  writeFileSync(entry,JSON.stringify(registration))
  installHostHooks({host:'codex',configDirectory,
    command:`env 'PARAREPO_HOME=${stateRoot}' '${nodePath}' '${cliPath}' hook codex`})
  assert.equal((await codex()).status,'awaiting_host')
  const observedCalls=readFileSync(calls,'utf8')
  writeFileSync(join(configDirectory,'read-error'),'')
  manager.observeHandshake('codex')
  assert.equal(readFileSync(calls,'utf8'),observedCalls)
  assert.equal((await codex()).status,'conflict')
  rmSync(join(configDirectory,'read-error'))
  assert.equal((await codex()).status,'connected')
  writeFileSync(entry,JSON.stringify({...registration,enabled:false}))
  assert.equal((await codex()).status,'conflict')
  writeFileSync(entry,JSON.stringify({...registration,enabled_tools:['pararepo_context']}))
  assert.equal((await codex()).status,'conflict')
  writeFileSync(entry,JSON.stringify({...registration,transport:{type:'streamable_http'}}))
  assert.equal((await codex()).status,'conflict')
  assert.ok(readFileSync(calls,'utf8').trim().split('\n').every(line=>line==='mcp get pararepo --json'))
})

function slowHost(base:string) {
  const config=join(base,'.codex')
  const executable=join(base,'slow-codex')
  mkdirSync(config)
  writeFileSync(executable,`#!/bin/sh
printf 'probe\\n' >> "$CODEX_HOME/probes"
for round in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  [ ! -e "$CODEX_HOME/release" ] || break
  sleep 0.1
done
printf '%s\\n' "Error: No MCP server named 'pararepo' found." >&2
exit 1
`,{mode:0o700})
  return {config,executable,release:()=>writeFileSync(join(config,'release'),'')}
}

test('Agent discovery remains responsive while a slow configuration probe is running', async t=>{
  const {base}=fixture(t)
  const {createHostManager}=await import('../src/hosts/manager.ts')
  const host=slowHost(base)
  const manager=createHostManager({home:base,stateRoot:join(base,'state'),cliPath:host.executable,nodePath:process.execPath,
    hostPaths:{codex:host.executable,claude:undefined,deepseek:undefined}})
  const first=manager.list()
  assert.equal(manager.list(),first,'overlapping requests should share the same probe')
  let finished=false
  void first.then(()=>{finished=true}).catch(()=>{})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(finished,false,'a slow Agent CLI must not block the main event loop')
  host.release()
  assert.equal((await first).hosts[0].status,'available')
  assert.equal(readFileSync(join(host.config,'probes'),'utf8'),'probe\n')
})

test('the dashboard answers real HTTP requests while an Agent settings request is waiting', async t=>{
  const {base}=fixture(t)
  const {createHostManager}=await import('../src/hosts/manager.ts')
  const {startServer}=await import('../src/server.ts')
  const {setTimeout:delay}=await import('node:timers/promises')
  const host=slowHost(base)
  const manager=createHostManager({home:base,stateRoot:join(base,'state'),cliPath:host.executable,nodePath:process.execPath,
    hostPaths:{codex:host.executable,claude:undefined,deepseek:undefined}})
  writeFileSync(join(base,'index.html'),'<!doctype html>')
  const server=await startServer({operations:[],handler:()=>null,assetsDir:base,
    localAgents:manager,overview:()=>({repos:[],matrices:[]})})
  try {
    assert.equal((await fetch(server.url+'/settings',{method:'HEAD'})).status,200)
    assert.equal(existsSync(join(host.config,'probes')),false)
    const pending=fetch(server.url+'/api/local/agents')
    let returned=false
    void pending.then(()=>{returned=true}).catch(()=>{})
    for(let i=0;!existsSync(join(host.config,'probes'))&&i<100;i++)await delay(10)
    assert.ok(existsSync(join(host.config,'probes')),'the settings request has reached the host probe')
    assert.deepEqual(await (await fetch(server.url+'/api/overview',{signal:AbortSignal.timeout(1500)})).json(),
      {repos:[],matrices:[]})
    assert.equal(returned,false,'the dashboard completes while the Agent probe is still running')
    host.release()
    assert.equal((await (await pending).json()).hosts[0].status,'available')
  } finally {host.release();await server.close()}
})
