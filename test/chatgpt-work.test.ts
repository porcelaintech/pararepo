import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { git } from '../src/git.ts';
import { workTurnFromMeta } from '../src/hosts/work-turn.ts';
import { executorLabel } from '../ui/src/overview.ts';

test('Work binds calls to host conversation and turn metadata, never a tool-call ID', () => {
  const turn = {thread_id:'work-thread', turn_id:'work-turn'};
  const result = workTurnFromMeta({'x-codex-turn-metadata':turn});
  assert.equal(result?.turnId, turn.turn_id);
  assert.deepEqual(workTurnFromMeta({'x-codex-turn-metadata':JSON.stringify(turn)}), result);
  assert.equal(workTurnFromMeta({'openai/session':'work', 'openai/toolCallId':'call'}), undefined);
  assert.equal(workTurnFromMeta({'openai/turnId':'turn'}), undefined);
  assert.equal(workTurnFromMeta({'x-codex-turn-metadata':'not json'}), undefined);
  const bare = {sessionId:'session',turnId:'turn'};
  assert.notDeepEqual(workTurnFromMeta(bare,'client-a'),workTurnFromMeta(bare,'client-b'));
  assert.equal(workTurnFromMeta(bare),undefined);
  const namespaced = {'org.future.agent/thread_id':'session','org.future.agent/turnId':'turn'};
  assert.deepEqual(workTurnFromMeta(namespaced),workTurnFromMeta({...bare,issuer:'org.future.agent'}));
  assert.equal(workTurnFromMeta({...namespaced,'another/session':'session','another/turnId':'turn'}),undefined);
  assert.equal(workTurnFromMeta({'brand-a/session':'same','brand-b/turnId':'turn'}),undefined);
  assert.deepEqual(workTurnFromMeta({...bare,issuer:'stable'},'brand-a'),workTurnFromMeta({...bare,issuer:'stable'},'brand-b'));
  assert.equal(workTurnFromMeta({'x-codex-turn-metadata':{chatgpt_conversation_id:'session',turn_id:'turn'}})?.turnId,'turn');
  assert.equal(workTurnFromMeta({'pararepo/turn':{issuer:'stable',sessionId:'session'},requestId:'request'}),undefined);
});

for (const portable of [false, true]) {
  test((portable ? 'Unknown MCP client' : 'Work') + ' registers, reconnects after a rename and delivers without native hook events', t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(),'pararepo-chatgpt-work-')));
    t.after(() => rmSync(root, {recursive:true, force:true}));
    const repo = join(root,'repo'), state = join(root,'state');
    mkdirSync(repo);
    git(repo, ['init','-b','main']);
    git(repo, ['config','user.name','Fixture']);
    git(repo, ['config','user.email','work@example.invalid']);
    git(repo, ['commit','--allow-empty','-m','Initial']);
    const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
    const environment = {...process.env, PARAREPO_HOME:state};
    delete environment.CODEX_THREAD_ID;
    delete environment.PARAREPO_ADAPTER_HOST;
    function metadata(session: string, turn: string, issuer = 'org.example.harness'): Record<string, unknown> {
      return portable ? {'pararepo/turn': {issuer, sessionId:session, turnId:turn}}
        : {'openai/session':session, 'openai/turnId':turn};
    }
    const first = metadata('one','first');
    const second = metadata('one','second');
    let clientName = 'Design Agent Preview';
    function call(name:string, args:Record<string,unknown>, meta: Record<string, unknown> = first) {
      const frames = [
        {id:1,method:'initialize',params:{protocolVersion:'2025-11-25',clientInfo:{name:clientName,version:'1'}}},
        {id:2,method:'tools/call',params:{name:'pararepo_'+name,arguments:args,_meta:meta}},
      ];
      const output = execFileSync(process.execPath,[cli,'mcp'],{
        encoding:'utf8',env:environment,cwd:repo,
        input:frames.map(f=>JSON.stringify({jsonrpc:'2.0',...f})).join('\n')+'\n',
      });
      const [hello, response] = output.trim().split('\n').map(line=>JSON.parse(line));
      assert.match(hello.result.instructions, /pararepo_begin/);
      assert.match(hello.result.instructions, /host and user control tool, sandbox and network permissions/);
      assert.ok(response.result, JSON.stringify(response.error));
      return JSON.parse(response.result.content[0].text);
    }
    const args = {id:'work-report',title:'Inspect fixture',goal:'Document the current result',repoPaths:[repo],
      contract:{scope:'Fixture result',acceptance:'Committed report'},target:'research'};
    assert.equal(call('begin',{...args,host:'chatgpt-work'},{}).code,'work_turn_unavailable');
    assert.equal(call('begin',{...args,host:'chatgpt-work',sessionId:'claimed'}).code,'host_session_mismatch');
    assert.equal(call('overview',{}).matrices.length,0);
    const started = call('begin',{...args,host:'ChatGPT Design Preview / 国际版'});
    assert.ok(started.matrix, JSON.stringify(started));
    const {id:matrixId,revision} = started.matrix;
    const {repoId,path} = started.workspaces[0];
    assert.notEqual(path, repo);
    clientName = 'Studio Agent 2';
    assert.equal(call('begin',{...args,host:'Future Agent / v2'}).workspaces[0].path,path);
    assert.equal(call('context',{}).active.length,1);
    const overview = call('overview',{}).matrices;
    assert.equal(overview.length,1);
    assert.equal(executorLabel(overview[0]),portable ? 'MCP Agent' : 'ChatGPT Work');
    if (portable) {
      assert.equal(call('context',{},metadata('one','first','org.other.client')).active.length,0);
      assert.equal(call('context',{}, {issuer:'org.example.harness',thread_id:'one',turn_id:'first'}).active.length,1);
      assert.equal(call('context',{}, {'org.example.harness/sessionId':'one','org.example.harness/turn_id':'first'}).active.length,1);
    }
    const other = metadata('two','first');
    assert.equal(call('context',{},other).active.length,0);
    assert.ok(call('context',{matrixId},other).code);
    assert.equal(call('activity',{matrixId,revision,state:'working',closeTurn:true}).code,'invalid_arguments');
    const waiting = call('activity',{matrixId,revision,state:'awaiting_user',question:'Include the fixture?',closeTurn:true});
    assert.deepEqual(waiting.turn,{ended:true});
    const {waitId} = waiting.matrix.activity;
    assert.ok(waitId);
    assert.ok(call('activity',{matrixId,revision,state:'working',waitId}).code);
    assert.deepEqual(call('work_end_turn',{}),{ended:true});
    assert.equal(call('activity',{matrixId,revision,state:'working',waitId}).code,'host_turn_ended');
    assert.equal(call('activity',{matrixId,revision,state:'working',waitId},second).matrix.activity.state,'working');
    assert.equal(call('context',{matrixId},first).code,'host_turn_superseded');
    const inlineWait = call('activity', {
      matrixId, revision, state:'awaiting_user', question:'Use the selected result?',
    }, second).matrix.activity.waitId;
    const reply = {matrixId, revision, state:'working', waitId:inlineWait, inlineReply:true};
    assert.ok(call('activity', reply, other).code);
    assert.equal(call('activity', reply, first).code, 'host_turn_superseded');
    assert.ok(call('activity', {...reply, waitId}, second).code);
    assert.ok(call('activity', {...reply, waitId:undefined}, second).code);
    assert.equal(call('context', {matrixId}, second).matrix.activity.state, 'awaiting_user');
    assert.equal(call('activity', reply, second).matrix?.activity?.state, 'working');
    assert.equal(call('activity', reply, second).matrix?.activity?.state, 'working');
    const nextWait = call('activity', {
      matrixId, revision, state:'awaiting_user', question:'Use the revised result?',
    }, second).matrix.activity.waitId;
    assert.notEqual(nextWait, inlineWait);
    assert.ok(call('activity', reply, second).code);
    assert.equal(call('activity', {...reply, waitId:nextWait}, second).matrix?.activity?.state, 'working');
    writeFileSync(join(path,'report.md'),'Verified fixture\n');
    assert.ok(call('finish',{matrixId,closeTurn:true},second).code);
    const priorHead = git(path,['rev-parse','HEAD']);
    writeFileSync(join(path,'unrelated.txt'),'Keep this edit');
    const request = {matrixId,research:{repoId,path:'report.md'},closeTurn:true};
    assert.ok(call('finish',request,second).code);
    assert.equal(git(path,['rev-parse','HEAD']),priorHead);
    assert.ok(call('finish',request,other).code);
    assert.equal(git(path,['rev-parse','HEAD']),priorHead);
    rmSync(join(path,'unrelated.txt'));
    const delivered = call('finish',request,second);
    assert.equal(delivered.matrix.stage,'delivered',JSON.stringify(delivered));
    assert.equal(git(path,['show','HEAD:report.md']),'Verified fixture');
    assert.equal(git(path,['status','--porcelain=v1']),'');
    assert.equal(readFileSync(delivered.delivery.outputs[0].reference,'utf8'),'Verified fixture\n');
    assert.deepEqual(delivered.turn,{ended:true});
    assert.equal(call('intake_review',{},second).code,'host_turn_ended');
    assert.equal(call('overview',{}).matrices[0].stage,'delivered');
    const third = metadata('one','third');
    const clarification = call('clarify',{outcomeId:'first',turnOutcomes:['first','second'],closeTurn:true},third);
    assert.equal(clarification.turn.ended,false);
    assert.deepEqual(clarification.turn.pendingOutcomes,['second']);
    const closed = call('clarify',{outcomeId:'second',closeTurn:true},third);
    assert.deepEqual(closed.turn,{ended:true});
  });
}
