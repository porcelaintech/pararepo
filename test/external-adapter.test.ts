import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { git } from '../src/git.ts';

test('a new local Agent registers through the same native event and stdio MCP contract', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pararepo-adapter-')));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const repo = join(dir,'product');
  mkdirSync(repo);
  git(repo, ['init','-b','main']);
  const options = {env:{...process.env,PARAREPO_HOME:join(dir,'state')},encoding:'utf8' as const,stdio:['pipe','pipe','pipe'] as const};
  const cli = new URL('../src/cli.ts',import.meta.url).pathname;
  const init = (name:string) => JSON.parse(execFileSync(process.execPath, [cli,'adapter',name], {...options,stdio:[...options.stdio]}));
  const kit = init('sample-agent');
  const otherKit = init('second-agent');
  assert.equal(kit.protocolVersion, 1);
  const event = (adapter:typeof kit, kind:string, turnId='first') => JSON.parse(execFileSync(
    adapter.events.command,adapter.events.args,{
      ...options,stdio:[...options.stdio],
      input:JSON.stringify({hook_event_name:kind,cwd:repo,session_id:'same-native-id',turn_id:turnId,source:'startup'}),
    },
  ) || '{}');
  const call = (name:string, args:Record<string,unknown>, connection:Record<string,string> = {}) => {
    const frames = [
      {id:1,method:'initialize',params:{protocolVersion:'2025-03-26'}},
      {id:2,method:'tools/call',params:{name:'pararepo_'+name,arguments:args}},
    ].map(frame => JSON.stringify({jsonrpc:'2.0',...frame})).join('\n') + '\n';
    const lines = execFileSync(kit.mcp.command,kit.mcp.args,{...options,stdio:[...options.stdio],env:{...options.env,...connection},input:frames});
    const result = lines.trim().split('\n').map(line=>JSON.parse(line)).find(message=>message.id===2).result;
    return {error:result.isError===true, value:JSON.parse(result.content[0].text)};
  };
  const before = event(kit,'SessionStart');
  const args = {id:'new',title:'Edit product',goal:'Update the page',repoPaths:[repo],
    contract:{scope:'Page heading',acceptance:'The new heading is visible'}};
  assert.equal(call('begin',{...args,...before.pararepo_session}).value.code,'preexisting_work');
  const prompted = event(kit,'UserPromptSubmit');
  const other = event(otherKit,'UserPromptSubmit');
  const identity = prompted.pararepo_session;
  assert.equal(identity.host,'adapter.sample-agent');
  assert.ok(!prompted.hookSpecificOutput.additionalContext.includes(identity.sessionToken));
  assert.notEqual(identity.sessionToken,other.pararepo_session.sessionToken);
  assert.equal(call('begin',{...args,...identity,host:other.pararepo_session.host}).value.code,'host_session_mismatch');

  const started = call('begin',{...args,...identity,host:'Example Coding v2'});
  assert.equal(started.error,false);
  const work = started.value.workspaces[0];
  assert.equal(started.value.matrix.sessionId,'adapter.sample-agent:same-native-id');
  assert.equal(work.root,repo);
  assert.notEqual(work.path,repo);
  assert.equal(event(kit,'UserPromptSubmit','second').pararepo_worktree,work.path);
  assert.equal(call('context',{matrixId:'new',...identity}).value.workspaces[0].path,work.path);
  assert.equal(call('context',{...other.pararepo_session,matrixId:'new'}).error,true);
  assert.equal(call('context',{...identity,host:'adapter.new-label',matrixId:'new'}).value.workspaces[0].path,work.path);
  const connection = {PARAREPO_ADAPTER_HOST:identity.host,PARAREPO_ADAPTER_SESSION_ID:identity.sessionId,
    PARAREPO_ADAPTER_SESSION_TOKEN:identity.sessionToken};
  assert.equal(call('context',{matrixId:'new'},connection).value.workspaces[0].path,work.path);
  assert.equal(call('context',{matrixId:'new',host:'Alias in UI'},connection).value.workspaces[0].path,work.path);
  assert.equal(call('context',{matrixId:'new'},{...connection,PARAREPO_ADAPTER_HOST:'New Product Name'}).value.workspaces[0].path,work.path);
  const aliasEvent = execFileSync(kit.events.command, [cli,'hook','New Product Name'], {
    ...options,stdio:[...options.stdio],
    input:JSON.stringify({issuer:'sample-agent',hook_event_name:'UserPromptSubmit',cwd:repo,session_id:'same-native-id',turn_id:'third'}),
  });
  assert.equal(JSON.parse(aliasEvent).pararepo_session.sessionToken,identity.sessionToken);
  assert.equal(call('context',{matrixId:'new',host:other.pararepo_session.host},connection).value.code,'host_session_mismatch');

  const invalid = spawnSync(kit.events.command,kit.events.args,{
    ...options,stdio:[...options.stdio],input:JSON.stringify({hook_event_name:'UserPromptSubmit',cwd:'relative'}),
  });
  assert.equal(invalid.status,1);
  assert.match(invalid.stderr,/native session ID and absolute working directory/);
});

test('the Pi extension uses a private per-session MCP connection and real lifecycle events', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pararepo-pi-adapter-')));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const repo = join(dir,'product');
  mkdirSync(repo);
  git(repo,['init','-b','main']);
  const extension = new URL('../src/hosts/pi/extension.mjs',import.meta.url).href;
  const launcher = new URL('../bin/pararepo',import.meta.url).pathname;
  const script = `
    import assert from 'node:assert/strict';
    import pararepoPi from ${JSON.stringify(extension)};
    const handlers = {};
    const mcp = {};
    const ctx = {cwd:process.cwd(),hasUI:false,sessionManager:{getSessionId:()=> 'pi-session'}};
    pararepoPi({
      on: (name,handler) => {handlers[name]=handler;},
      registerMcpServer: (name,options) => {mcp[name]=options;}
    });
    handlers.session_start({reason:'new'},ctx);
    const {PARAREPO_ADAPTER_HOST:host,PARAREPO_ADAPTER_SESSION_TOKEN:token} = mcp.pararepo.env;
    assert.equal(host,'adapter.pi');
    assert.match(token,/^pr_s_/);
    assert.equal(handlers.before_agent_start({messageType:'custom'},ctx),undefined);
    const result=handlers.before_agent_start({messageType:'user',systemPrompt:'Original prompt'},ctx);
    assert.ok(result.systemPrompt.startsWith('Original prompt'));
    assert.ok(result.systemPrompt.includes('adapter.pi'));
    assert.ok(!result.systemPrompt.includes(token));
    const {spawnSync} = await import('node:child_process');
    function call(id) {
      const input=[
        {id:1,method:'initialize',params:{protocolVersion:'2025-03-26'}},
        {id:2,method:'tools/call',params:{name:'pararepo_begin',arguments:{id,title:'Fix',goal:'Fix heading',
          repoPaths:[process.cwd()],contract:{scope:'Heading',acceptance:'Heading is visible'}}}},
      ].map(frame=>JSON.stringify({jsonrpc:'2.0',...frame})).join('\\n')+'\\n';
      const response=spawnSync(mcp.pararepo.command,mcp.pararepo.args,{
        input,encoding:'utf8',env:{...process.env,...mcp.pararepo.env},
      });
      assert.equal(response.status,0,response.stderr);
      return JSON.parse(JSON.parse(response.stdout.trim().split('\\n').at(-1)).result.content[0].text);
    }
    const first=call('pi-first');
    assert.ok(first.matrix,JSON.stringify(first));
    assert.equal(first.matrix.sessionId,'adapter.pi:pi-session');
    const continuation=handlers.agent_before_settle({entries:[]},ctx);
    assert.equal(continuation.continue,true);
    assert.match(continuation.entries[0].content,/pi-first/);
    handlers.agent_settled({aborted:false},ctx);
    const {SessionDiscovery}=await import(${JSON.stringify(new URL('../src/discovery.ts',import.meta.url).href)});
    const discovery=new SessionDiscovery(process.env.PARAREPO_HOME);
    assert.equal(discovery.currentPrompt('adapter.pi','pi-session').promptEnded,true);
    discovery.close();
  `;
  const result=spawnSync(process.execPath,['--input-type=module','-e',script],{
    cwd:repo,encoding:'utf8',env:{...process.env,PARAREPO_BIN:launcher,PARAREPO_HOME:join(dir,'state')},
  });
  assert.equal(result.status,0,result.stderr);
});
