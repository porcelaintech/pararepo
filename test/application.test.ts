import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalRuntime } from '../src/local.ts';
import { git } from '../src/git.ts';
import { makeApplication } from '../src/app.ts';
import { SessionDiscovery } from '../src/discovery.ts';
import { activityLabel, decodeOverview, developmentProgress, workflowIssue, workPhase, workspaceSections } from '../ui/src/overview.ts';

test('native tool completions refresh the matching worktree without disturbing parallel Matrices', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pararepo-parallel-activity-')));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  git(repo, ['init', '-b', 'main']);
  git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid.example', 'commit', '--allow-empty', '-m', 'Baseline']);
  const rt = new LocalRuntime(join(dir, 'state'));
  const sessions = new SessionDiscovery(rt.home);
  const app = makeApplication(rt, undefined, sessions);
  t.after(() => {
    app.close();
    sessions.close();
    rt.close();
    rmSync(dir, {recursive:true, force:true});
  });
  const host = 'codex', sessionId = process.env.CODEX_THREAD_ID || 'parallel', turnId = 'turn';
  sessions.install();
  const {sessionToken} = sessions.record({host, sessionId, cwd:repo, event:'UserPromptSubmit', turnId});
  const call = (name: string, args: Record<string, unknown>) =>
    app.handler('pararepo_' + name, {host, sessionId, sessionToken, ...args}, {access:'write', transport:'stdio'}) as any;
  const begin = (id: string) => call('begin', {
    id, title:id, goal:'Inspect the baseline', repoPaths:[repo], target:'research',
    contract:{scope:'Baseline records', acceptance:'Report the findings'},
  });
  const first = await begin('first');
  const second = await begin('second');
  const repoId = first.workspaces[0].repoId;
  const rows = () => decodeOverview(rt.overview()).matrices;
  const active = () => rows().filter(m => developmentProgress(m, repoId).tone === 'active').map(m => m.id).sort();
  const state = (id: string) => rows().find(m => m.id === id)!.activity!;
  const toolDone = (cwd: string, extra = {}) => execFileSync(process.execPath,
    [new URL('../src/cli.ts', import.meta.url).pathname, 'hook', host], {
      env:{...process.env, PARAREPO_HOME:rt.home},
      input:JSON.stringify({hook_event_name:'PostToolUse', session_id:sessionId, turn_id:turnId, cwd, tool_name:'exec', ...extra}),
    });

  assert.deepEqual(active(), ['first','second']);
  const initialFirst = state('first'), initialSecond = state('second');
  const rootFile = 'output staged.txt', untracked = 'untracked\nfile.txt';
  writeFileSync(join(repo, rootFile), 'staged');
  git(repo, ['add', '--', rootFile]);
  writeFileSync(join(repo, rootFile), 'working');
  writeFileSync(join(repo, untracked), 'untouched');
  const event = {tool_name:'Write', tool_input:{file_path:join(repo, rootFile)}};
  const warning = JSON.parse(toolDone(repo, event).toString()).hookSpecificOutput.additionalContext;
  assert.match(warning, /original checkout/);
  assert.ok(warning.includes(rootFile));
  assert.ok(warning.includes(first.workspaces[0].path) && warning.includes(second.workspaces[0].path));
  assert.equal(toolDone(repo, {...event, turn_id:'stale-turn'}).toString(), '');
  assert.equal(toolDone(repo, {tool_name:'Write', tool_input:{file_path:join(dir, 'outside.txt')}}).toString(), '');
  const audit = await call('audit', {repoId});
  assert.deepEqual(audit.originalCheckout, {path:repo, dirty:true, changes:[
    {status:'AM', path:rootFile}, {status:'??', path:untracked},
  ]});
  assert.ok(audit.tasks.every((task: {dirty: boolean}) => task.dirty === false));
  assert.equal(git(repo, ['show', ':' + rootFile]), 'staged');
  toolDone(repo);
  assert.deepEqual(state('first'), initialFirst);
  assert.deepEqual(state('second'), initialSecond);
  toolDone(first.workspaces[0].path, {turn_id:'wrong-turn'});
  assert.deepEqual(state('first'), initialFirst);
  toolDone(first.workspaces[0].path);
  assert.ok(state('first').observedAt > initialFirst.observedAt);
  assert.deepEqual(state('second'), initialSecond);
  const refreshedFirst = state('first');
  toolDone(repo, {tool_name:'Write', tool_input:{file_path:join(first.workspaces[0].path,'report.txt')}});
  assert.equal(rows().find(m => m.id === 'first')!.stage, 'developing');
  assert.ok(state('first').observedAt > refreshedFirst.observedAt);
  assert.deepEqual(state('second'), initialSecond);
  const editedFirst = state('first');
  await call('activity', {matrixId:'second', revision:1, state:'paused'});
  toolDone(second.workspaces[0].path);
  assert.deepEqual(active(), ['first']);
  assert.equal(state('second').state, 'paused');
  assert.deepEqual(state('first'), editedFirst);
});

test('the original native Matrix waits for a decision, resumes in the same worktree, and delivers actual HTML', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pararepo-application-test-')));
  const rt = new LocalRuntime(join(dir, 'state'));
  const sessions = new SessionDiscovery(rt.home);
  try {
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Pararepo fixture']);
    git(repo, ['config', 'user.email', 'fixture@invalid.example']);
    mkdirSync(join(repo, 'test'));
    writeFileSync(join(repo, 'index.html'), '<h1>Initial</h1>');
    for (const stage of ['fork', 'integration', 'artifact'])
      writeFileSync(
        join(repo, 'test', 'pararepo.' + stage + '.mjs'),
        "import {copyFileSync} from 'node:fs';copyFileSync('index.html',process.env.PARAREPO_OUTPUT_DIR+'/result.html');",
      );
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'Initial fixture']);
    writeFileSync(join(repo, 'unowned.txt'), 'untouched');
    sessions.install();
    const identity = sessions.record({
      host: 'claude',
      sessionId: 'app-test-session',
      event: 'UserPromptSubmit',
      cwd: repo,
      turnId: 'initial',
    });
    let checked = false;
    const app = makeApplication(
      rt,
      () => {
        if (checked) return;
        checked = true;
        throw new Error('Simulated host registry inspection failure');
      },
      sessions,
    );
    const auth = { host: 'claude', sessionId: 'app-test-session', sessionToken: identity.sessionToken };
    const local = { access: 'write', transport: 'stdio' } as const;
    const call = (name: string, args: Record<string, unknown>) =>
      app.handler('pararepo_' + name, { ...auth, ...args }, local) as any;
    const start = await call('begin', {
      id: 'one',
      title: 'Update heading',
      goal: 'Display the new heading',
      contract: {scope:'Page heading', acceptance:'The page displays the requested heading'},
      repoPaths: [repo],
    });
    assert.equal(checked, true);
    const repoId = start.workspaces[0].repoId,
      matrixId = 'one';
    assert.equal(start.matrix.sessionId, 'claude:app-test-session');
    const browserRow = () => decodeOverview(rt.overview()).matrices.find(m => m.id === matrixId)!;
    const hook = (event: string, turnId: string, extra = {}) => JSON.parse(execFileSync(process.execPath,
      [new URL('../src/cli.ts', import.meta.url).pathname, 'hook', 'claude'], {
        env: { ...process.env, PARAREPO_HOME: rt.home },
        input: JSON.stringify({ hook_event_name: event, session_id: auth.sessionId, turn_id: turnId, cwd: repo, ...extra }),
        encoding: 'utf8',
      }) || '{}');
    const activity = { matrixId, revision: 1 };
    const question = 'Use “Updated” as the new heading?';
    assert.equal(activityLabel(browserRow()), '正在工作');
    const beforeWait = browserRow();
    assert.equal(beforeWait.executor, 'claude');
    assert.equal(Object.hasOwn(beforeWait, 'sessionId'), false);
    const toolDone = (turnId: string, extra = {}) => hook('PostToolUse', turnId, {tool_name: 'exec', ...extra});
    toolDone('wrong-turn');
    toolDone('initial', {agent_id:'child'});
    assert.deepEqual(browserRow().activity, beforeWait.activity);
    toolDone('initial');
    assert.ok(browserRow().activity!.observedAt > beforeWait.activity!.observedAt);
    assert.equal(browserRow().activity!.startedAt, beforeWait.activity!.startedAt);
    const waiting = await call('activity', { ...activity, state: 'awaiting_user', question });
    const waitId = waiting.matrix.activity.waitId;
    assert.equal((await call('activity', { ...activity, state: 'awaiting_user', question })).matrix.activity.waitId, waitId);
    assert.equal(activityLabel(browserRow()), '等你确认：' + question);
    assert.equal('waitId' in browserRow().activity!, false);
    assert.equal(browserRow().stage, beforeWait.stage);
    assert.deepEqual(await call('intake_review'), {reviewed:true});
    assert.notEqual(hook('Stop', 'initial').decision, 'block');
    assert.equal(browserRow().activity?.state, 'awaiting_user');
    rt.store.recordStage({ ...activity, stage: 'blocked', reason: 'Earlier check needs attention' });
    const blocked = browserRow();
    assert.equal(workflowIssue(blocked), '流程待处理');
    toolDone('initial');
    assert.deepEqual(browserRow().activity, blocked.activity);
    const resume = { ...activity, state: 'working', phase: 'developing', waitId };
    await assert.rejects(call('activity', resume), /current turn/);
    await assert.rejects(call('submit', { matrixId, repoId }), /waiting for a decision/);
    hook('UserPromptSubmit', 'unrelated');
    assert.equal((await call('context', { matrixId })).matrix.activity.waitId, waitId);
    assert.equal(browserRow().activity?.state, 'awaiting_user');
    const other = await call('begin', {
      id: 'two', title: 'Another request', goal: 'Independently inspect a different result', repoPaths: [repo],
      contract: {scope:'Inspection report', acceptance:'Report identifies the second result'},
    });
    assert.equal(other.matrix.activity.state, 'working');
    assert.equal(browserRow().activity?.state, 'awaiting_user');
    const foreign = sessions.record({host:'claude', sessionId:'foreign', cwd:repo, event:'UserPromptSubmit'});
    await assert.rejects(call('activity', {
      ...resume, sessionId: foreign.sessionId, sessionToken: foreign.sessionToken,
    }), /another native conversation/);
    const foreignBegin = (id: string, sessionId: string, sessionToken: string) =>
      call('begin', { id, title: 'Parallel change ' + id, goal: 'Edit a different file', repoPaths: [repo],
        contract: {scope:id, acceptance:'Change is visible in its corresponding file'},
        sessionId, sessionToken });
    const third = sessions.record({host:'claude', sessionId:'third', cwd:repo, event:'UserPromptSubmit'});
    await Promise.all([
      foreignBegin('foreign-task', foreign.sessionId, foreign.sessionToken),
      foreignBegin('third-task', third.sessionId, third.sessionToken),
    ]);
    assert.deepEqual(decodeOverview(rt.overview()).matrices.filter(m => m.activity?.state === 'working')
      .map(m => m.id).sort(), ['foreign-task', 'third-task', 'two']);
    rt.store.endTurnActivity(foreign.key, foreign.promptSequence, true);
    assert.equal(rt.store.getMatrix('foreign-task').activity?.state, 'paused');
    assert.throws(() => rt.store.recordActivity({matrixId:'foreign-task', revision:1,
      state:'working', sessionId:foreign.key, promptSequence:foreign.promptSequence}), /turn has ended/);
    rt.store.endPreviousTurnActivity(third.key, third.promptSequence + 1);
    assert.equal(rt.store.getMatrix('third-task').activity?.state, 'unknown');
    hook('Stop', 'unrelated');
    hook('UserPromptSubmit', 'answer');
    await assert.rejects(call('activity', { ...resume, waitId: 'stale-wait' }), /current question/);
    const resumed = await call('activity', resume);
    assert.equal(resumed.matrix.id, matrixId);
    assert.equal(resumed.matrix.digest, start.matrix.digest);
    assert.deepEqual(resumed.workspaces, start.workspaces);
    assert.equal((await call('activity', resume)).matrix.activity.observedAt, resumed.matrix.activity.observedAt);
    assert.equal(activityLabel(browserRow()), '正在工作');
    assert.equal(browserRow().stage, 'developing');
    assert.equal(browserRow().lastFailure?.reason, blocked.reason);
    assert.equal(workPhase(blocked), 'developing');
    // Retries or stop notifications from the earlier turn must not hide resumed work.
    hook('UserPromptSubmit', 'initial');
    hook('Stop', 'unrelated');
    assert.equal(activityLabel(browserRow()), '正在工作');
    assert.equal(browserRow().lastFailure?.reason, 'Earlier check needs attention');
    const revised = await call('revise', {
      ...activity, goal: 'Display the confirmed Updated heading', reason: 'User confirmed the new heading',
    });
    assert.equal(revised.id, matrixId);
    assert.equal(revised.revision, 2);
    assert.equal(activityLabel(browserRow()), '正在工作');
    const edit = await call('exec', {
      matrixId,
      repoId,
      argv: ['/bin/sh', '-c', "printf '<h1>Updated</h1>' > index.html"],
    });
    assert.equal(edit.exitCode, 0, edit.stderr);
    assert.equal(readFileSync(join(repo, 'index.html'), 'utf8'), '<h1>Initial</h1>');
    await call('submit', { matrixId, repoId, paths: ['index.html'] });
    const accepted = await call('receive', { repoId, key: 'accept-one' });
    assert.equal(accepted.state, 'accepted');
    const finish = await call('finish', { matrixId });
    assert.equal(finish.matrix.stage, 'delivered');
    assert.equal(browserRow().activity, null);
    assert.equal(readFileSync(finish.delivery.outputs[0].reference, 'utf8'), '<h1>Updated</h1>');
    assert.equal(readFileSync(join(repo, 'unowned.txt'), 'utf8'), 'untouched');
    const obsolete = {matrixId: 'obsolete', revision: 1};
    await call('begin', {id: obsolete.matrixId, title: 'Earlier implementation', repoPaths: [repo],
      goal: 'Supply an earlier implementation of the heading',
      contract: {scope: 'Earlier heading implementation', acceptance: 'Heading is visible'}});
    rt.store.recordStage({ ...obsolete, stage: 'validating' });
    rt.store.recordStage({ ...obsolete, stage: 'blocked', reason: 'Earlier verification failed' });
    const obsoleteWait = await call('activity', {...obsolete, state: 'awaiting_user', question: 'Repair the old check?'});
    hook('Stop', 'answer');
    assert.throws(() => rt.supersedeWait('obsolete', 2, matrixId, 2), /revision changed/);
    assert.throws(() => rt.supersedeWait('obsolete', 1, 'two', 1), /absent from the trusted baseline/);
    assert.equal(rt.store.getMatrix('obsolete').activity?.state, 'awaiting_user');
    assert.ok(obsoleteWait.matrix.activity.waitId);
    const cleared = rt.supersedeWait('obsolete', 1, matrixId, 2);
    assert.equal(cleared.stage, 'superseded');
    assert.equal(cleared.activity, null);
    assert.equal(cleared.delivery, null);
    assert.equal(cleared.lastFailure?.reason, 'Earlier verification failed');
    assert.throws(() => rt.store.recordStage({...obsolete, stage: 'developing'}), /stage change not permitted/);
    assert.ok(!rt.unfinishedWork('claude:app-test-session').some(m => m.matrixId === 'obsolete'));
    const overview = decodeOverview(rt.overview());
    const sections = workspaceSections(overview.repos.find(r => r.id === repoId), overview.matrices);
    assert.ok(sections.history.some(m => m.id === 'obsolete' && !activityLabel(m) && !workflowIssue(m)));
    assert.ok(!sections.development.some(m => m.id === 'obsolete'));
    const supersession = rt.store.events().find(e => e.event === 'matrix.superseded');
    assert.equal((supersession?.data as {evidenceId?: string})?.evidenceId, finish.delivery.evidenceId);

  } finally {
    sessions.close();
    rt.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('intake keeps an unclear sibling off the board and revises exactly one clarified outcome', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pararepo-intake-')));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  git(repo, ['init','-b','main']);
  const rt = new LocalRuntime(join(dir, 'state'));
  const discovery = new SessionDiscovery(rt.home);
  discovery.install();
  const app = makeApplication(rt, undefined, discovery);
  t.after(() => { app.close(); rt.close(); rmSync(dir, {recursive:true, force:true}); });
  const prompt = (turnId:string) => discovery.record({
    host:'claude', sessionId:'intake', cwd:repo, event:'UserPromptSubmit', turnId,
  });
  const first = prompt('two goals');
  const call = (name:string, args:Record<string,unknown> = {}) => app.handler('pararepo_' + name,
    {...args, host:'claude', sessionId:first.sessionId, sessionToken:first.sessionToken},
    {transport:'stdio', access:'write'});
  const rows = () => decodeOverview(rt.overview()).matrices
    .map(m => [m.id, m.revision]).sort();
  const heading = {id:'heading', title:'Page title', goal:'Show the requested title', repoPaths:[repo],
    display:{module:'  工作台  ',name:'页面标题'},
    contract:{scope:'Task list heading', acceptance:'Heading reads This week'}};
  const sorting = {id:'sorting', title:'Task order', goal:'Change sorting', repoPaths:[repo]};
  await call('begin', heading);
  assert.deepEqual(rt.store.getMatrix('heading').display, {module:'工作台', name:'页面标题'});
  await assert.rejects(call('begin', sorting), /contract/);
  await call('clarify');
  assert.equal(rt.continuation(first.key, first.promptSequence), null);
  assert.deepEqual(rows(), [['heading',1]]);
  const second = prompt('sort by deadline');
  assert.equal(rt.continuation(second.key, second.promptSequence), null);
  const contract = {scope:'Task list order', acceptance:'Earlier deadline appears first'};
  await call('begin', {...sorting, contract});
  await call('begin', {...sorting, contract});
  assert.deepEqual(rows(), [['heading',1],['sorting',1]]);
  prompt('change only the heading');
  await assert.rejects(call('revise', {matrixId:'heading', revision:1, reason:'Empty label', display:{}}));
  await assert.rejects(call('revise', {matrixId:'heading', revision:1, reason:'Internal label', display:{internal:'heading'}}));
  await call('revise', {matrixId:'heading', revision:1, reason:'User changed the heading',
    display:{name:'本周标题'},
    contract:{...heading.contract, acceptance:'Heading reads Upcoming'}});
  assert.deepEqual(rt.store.getMatrix('heading').display, {module:'工作台',name:'本周标题'});
  assert.equal(rt.store.getMatrix('heading').title, 'Page title');
  assert.deepEqual(rows(), [['heading',2],['sorting',1]]);
  assert.deepEqual(rt.store.getMatrix('sorting').contract, contract);
});

test('external tool activity does not claim native turns and explicit intake remains enforced', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pararepo-intake-closeout-')));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  git(repo, ['init', '-b', 'main']);
  const rt = new LocalRuntime(join(dir, 'state'));
  const discovery = new SessionDiscovery(rt.home);
  discovery.install();
  const app = makeApplication(rt, undefined, discovery);
  t.after(() => { app.close(); discovery.close(); rt.close(); rmSync(dir, {recursive:true, force:true}); });
  const seed = await rt.begin({
    id:'seed', title:'Manage fixture', goal:'Establish the repository',
    contract:{scope:'Fixture', acceptance:'Fixture available'}, repoPaths:[repo],
  });
  const repoId = seed.workspaces[0].repoId;
  const sessionId = 'intake-closeout';
  const auth = discovery.record({host:'claude', sessionId, cwd:repo, event:'SessionStart', source:'startup'});
  const hook = (event: string, turnId: string, extra: Record<string, unknown> = {}) => JSON.parse(execFileSync(
    process.execPath, [new URL('../src/cli.ts', import.meta.url).pathname, 'hook', 'claude'], {
      env: {...process.env, PARAREPO_HOME:rt.home}, encoding:'utf8',
      input:JSON.stringify({hook_event_name:event, session_id:sessionId, turn_id:turnId, cwd:repo, ...extra}),
    },
  ) || '{}');
  const call = (name: string, args: Record<string, unknown> = {}) => app.handler('pararepo_' + name,
    {host:'claude', sessionId, sessionToken:auth.sessionToken, ...args}, {access:'write', transport:'stdio'});
  const tool = (turn: string, tool_name = 'Read', extra = {}) => hook('PostToolUse', turn, {tool_name, ...extra});
  const audit = () => rt.repositoryAudit(repoId).unreviewedIntake;
  const nested = join(repo, 'nested');
  mkdirSync(nested);
  git(nested, ['init', '-b', 'main']);

  hook('UserPromptSubmit', 'discussion');
  tool('obsolete');
  tool('discussion', 'Read', {cwd:nested});
  tool('discussion', 'Bash');
  assert.deepEqual(hook('Stop', 'discussion'), {});
  assert.deepEqual(audit(), []);

  hook('UserPromptSubmit', 'interrupted');
  tool('interrupted', 'mcp__github__get_repository');
  assert.deepEqual(hook('Stop', 'interrupted', {interrupted:true}), {});
  assert.deepEqual(audit(), []);

  hook('UserPromptSubmit', 'unregistered tools');
  for (const name of ['Bash', 'mcp__github__get_repository', 'Write']) {
    const extra = {tool_name:name, tool_input:{file_path:join(repo, 'notes')}};
    assert.deepEqual(hook('PreToolUse', 'unregistered tools', extra), {});
    assert.deepEqual(hook('PostToolUse', 'unregistered tools', extra), {});
  }
  assert.deepEqual(hook('Stop', 'unregistered tools'), {});
  assert.deepEqual(audit(), []);
  assert.deepEqual(rt.store.activeMatricesForSession(auth.key), []);
  await assert.rejects(call('intake_review'), /current turn/);

  hook('UserPromptSubmit', 'multiple outcomes');
  tool('multiple outcomes');
  const first = {
    id:'recorded', target:'research', title:'Research result', goal:'Inspect the fixture',
    contract:{scope:'Fixture', acceptance:'Research delivered'}, repoPaths:[repo],
  };
  await call('begin', {...first, turnOutcomes:['recorded', 'another', 'choose-sorting']});
  await call('begin', first);
  await assert.rejects(call('intake_review'), /another, choose-sorting/);
  const incomplete = hook('Stop', 'multiple outcomes');
  assert.match(incomplete.reason, /Unresolved independent outcomes.*another.*choose-sorting/);
  assert.deepEqual(audit(), []);
  assert.deepEqual(hook('PreToolUse', 'multiple outcomes', {tool_name:'Bash'}), {});
  await call('clarify', {outcomeId:'choose-sorting'});
  await assert.rejects(call('intake_review'), /another/);
  assert.match(hook('Stop', 'multiple outcomes').reason, /Unresolved independent outcomes.*another/);
  const another = await call('begin', {...first, id:'another'}) as Awaited<ReturnType<LocalRuntime['begin']>>;
  assert.deepEqual(await call('intake_review'), {reviewed:true});
  assert.equal(rt.store.activeMatricesForSession(auth.key).length,2);
  assert.deepEqual(hook('Stop', 'multiple outcomes'), {});
  assert.deepEqual(audit(), []);

  hook('UserPromptSubmit', 'unrelated later work');
  const before = rt.store.activeMatricesForSession(auth.key).map(m => m.activity);
  tool('unrelated later work', 'Bash');
  tool('unrelated later work', 'Write', {tool_input:{file_path:join(another.workspaces[0].path, 'ordinary-notes')}});
  assert.deepEqual(hook('Stop', 'unrelated later work'), {});
  assert.deepEqual(rt.store.activeMatricesForSession(auth.key).map(m => m.activity), before);
  assert.deepEqual(audit(), []);
});

test('an ambiguous existing repository is visible before choosing its product baseline', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pararepo-observe-')));
  const rt = new LocalRuntime(join(dir, 'state'));
  try {
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'fixture']);
    git(repo, ['config', 'user.email', 'fixture@invalid.example']);
    writeFileSync(join(repo, 'index.html'), 'one');
    git(repo, ['add', '.']);
    git(repo, ['commit', '--date=2026-01-01T08:00:00+08:00', '-m', 'one']);
    git(repo, ['checkout', '-b', 'alternative']);
    writeFileSync(join(repo, 'index.html'), 'two');
    git(repo, ['commit', '-am', 'two']);
    const app = makeApplication(rt);
    const ctx = { access: 'write', transport: 'local' } as const;
    const args = { id:'new-task', title:'Identify expected product', goal:'Select the intended baseline', repoPaths:[repo],
      contract:{scope:'Product baseline', acceptance:'The chosen branch is identified'} };
    try {
      await assert.rejects(Promise.resolve(app.handler('pararepo_begin', args, ctx)), /needs_baseline/);
      const unavailable = decodeOverview(rt.overview());
      assert.equal(unavailable.matrices.length, 0);
      assert.equal(unavailable.repos.length, 1);
      assert.equal(unavailable.repos[0].trustedHead, null);
      assert.equal(unavailable.registrationIssues?.[0]?.kind, 'baseline');
      assert.deepEqual(unavailable.registrationIssues?.[0]?.repoIds, [unavailable.repos[0].id]);
      await app.handler('pararepo_begin', {...args,targetRef:'refs/heads/main'}, ctx);
      assert.equal(decodeOverview(rt.overview()).registrationIssues?.length, 0);
      assert.equal(rt.overview().matrices.length, 1);
    } finally { app.close(); }
    const r = await rt.attach(repo, 'refs/heads/main');
    assert.equal(rt.overview().repos.length, 1);
    assert.equal(r.trustedHead, git(repo, ['rev-parse', 'main']));
    const [overviewRepo] = decodeOverview(rt.overview()).repos;
    assert.equal(overviewRepo.trustedHeadCommittedAt, git(repo, ['show', '-s', '--format=%cI', 'main']));
    assert.notEqual(overviewRepo.trustedHeadCommittedAt, git(repo, ['show', '-s', '--format=%aI', 'main']));
    assert.equal(readFileSync(join(repo, 'index.html'), 'utf8'), 'two');
  } finally {
    rt.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex project intake resolves an editable worktree outside the project mirror and can retry the same requirement', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pararepo-codex-project-')));
  const worktreeHost = join(dir, 'main-worktree');
  const product = join(dir, 'product');
  const resources = join(product, 'resources');
  const snapshot = join(product, 'current');
  const mirror = join(dir, '.chatgpt-projects', 'project');
  for (const path of [worktreeHost, snapshot, mirror]) mkdirSync(path, { recursive: true });
  writeFileSync(join(snapshot, 'README.md'), 'Frozen product source');
  git(worktreeHost, ['init', '-b', 'historical']);
  git(worktreeHost, ['config', 'user.name', 'fixture']);
  git(worktreeHost, ['config', 'user.email', 'fixture@invalid.example']);
  git(worktreeHost, ['commit', '--allow-empty', '-m', 'Historical source']);
  git(worktreeHost, ['worktree', 'add', '-b', 'codex/resources-base', resources]);
  git(resources, ['commit', '--allow-empty', '-m', 'Product source']);
  const base = git(resources, ['rev-parse', 'HEAD']);
  symlinkSync(resources, join(mirror, 'product-current'), 'dir');
  const manifest = { schema_version: 1, canonical_entry: 'product-current',
    git_common_dir: join(worktreeHost, '.git'), branch_observed: 'codex/resources-base',
    stable_source_entry: snapshot };
  const manifestPath = join(mirror, 'CANONICAL_REPO.json');
  const writeManifest = (changes = {}) => writeFileSync(manifestPath, JSON.stringify({ ...manifest, ...changes }));
  writeManifest();

  const rt = new LocalRuntime(join(dir, 'state'));
  const discovery = new SessionDiscovery(rt.home);
  discovery.install();
  const app = makeApplication(rt, undefined, discovery);
  t.after(() => { app.close(); discovery.close(); rt.close(); rmSync(dir, { recursive: true, force: true }); });
  const sessionId = 'codex-project-intake';
  const auth = discovery.record({ host: 'codex', sessionId, cwd: mirror, event: 'UserPromptSubmit', turnId: 'request' });
  const inheritedThread = process.env.CODEX_THREAD_ID;
  process.env.CODEX_THREAD_ID = sessionId;
  t.after(() => {
    if (inheritedThread === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = inheritedThread;
  });
  const call = (name: string, args: Record<string, unknown> = {}) => app.handler('pararepo_' + name,
    { host: 'codex', sessionId, sessionToken: auth.sessionToken, ...args }, { transport: 'stdio', access: 'write' });
  const hint = { repoPaths: [resources], targetRef: 'refs/heads/codex/resources-base' };
  const hook = JSON.parse(execFileSync(process.execPath,
    [new URL('../src/cli.ts', import.meta.url).pathname, 'hook', 'codex'], {
      env: { ...process.env, PARAREPO_HOME: rt.home }, encoding: 'utf8',
      input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: sessionId, turn_id: 'request', cwd: mirror }),
    }));
  assert.ok(hook.hookSpecificOutput.additionalContext.includes(JSON.stringify(hint)));
  assert.deepEqual(await call('context'), { sessionId: 'codex:' + sessionId, active: [], workspaces: [], projectRepository: hint });
  assert.deepEqual(rt.overview().repos, []);

  const args = { id: 'new-outcome', title: 'New project work', goal: 'Update the product',
    contract: { scope: 'Product source', acceptance: 'The expected development source is selected' } };
  await assert.rejects(call('begin', { ...args, repoPaths: [snapshot] }),
    error => error instanceof Error && error.message.includes('same ID') && error.message.includes(JSON.stringify(hint)));
  assert.equal(rt.overview().matrices.length, 0);
  assert.equal(rt.overview().registrationIssues.length, 1);

  for (const changes of [
    { branch_observed: 'historical' },
    { git_common_dir: mirror },
    { canonical_entry: 'missing' },
    { canonical_entry: '../product/resources' },
  ]) {
    writeManifest(changes);
    assert.equal(Object.hasOwn(await call('context') as object, 'projectRepository'), false);
  }
  writeFileSync(manifestPath, 'invalid');
  assert.equal(Object.hasOwn(await call('context') as object, 'projectRepository'), false);
  writeManifest();

  const begun = await call('begin', { ...args, ...hint }) as Awaited<ReturnType<LocalRuntime['begin']>>;
  assert.equal(begun.matrix.id, args.id);
  assert.equal(begun.workspaces[0].root, resources);
  assert.equal(git(begun.workspaces[0].path, ['rev-parse', 'HEAD']), base);
  assert.equal(rt.overview().registrationIssues.length, 0);
});

test('native intake preserves identity across discussion, research, retry, pause and a new user turn', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pararepo-turn-intake-')));
  const repo = join(dir, 'product');
  mkdirSync(repo);
  git(repo, ['init', '-b', 'main']);
  const rt = new LocalRuntime(join(dir, 'state'));
  const discovery = new SessionDiscovery(rt.home);
  discovery.install();
  const app = makeApplication(rt, undefined, discovery);
  t.after(() => { app.close(); rt.close(); rmSync(dir, {recursive:true, force:true}); });
  const event = (kind: 'UserPromptSubmit' | 'Stop', turnId: string) => discovery.record({
    host:'claude', sessionId:'conversation', cwd:repo, turnId, event:kind,
  });
  const identity = event('UserPromptSubmit', 'discussion');
  const call = (name: string, args: Record<string, unknown> = {}) => app.handler('pararepo_' + name,
    {...args, host:'claude', sessionId:identity.sessionId, sessionToken:identity.sessionToken},
    {transport:'stdio', access:'write'}) as Promise<any>;
  const investigation = {id:'export-research', title:'调查导出耗时', goal:'定位导出慢的原因', target:'research',
    repoPaths:[repo], contract:{scope:'调查导出路径', acceptance:'列出导致耗时的源码与证据'}};
  assert.deepEqual((await call('context')).active, []);
  event('Stop', 'discussion');
  await assert.rejects(call('begin', investigation), /current user turn/);
  assert.deepEqual(rt.overview().matrices, []);
  event('UserPromptSubmit', 'investigation');
  const result = await call('begin', investigation);
  assert.equal(result.matrix.target, 'research');
  assert.equal((await call('begin', investigation)).workspaces[0].path, result.workspaces[0].path);
  const repair = {...investigation, id:'export-fix', target:'repo_accepted', title:'修复导出耗时', goal:'缩短导出时间'};
  await call('begin', repair);
  const activity = {matrixId:repair.id, revision:1};
  await call('activity', {...activity, state:'paused'});
  await assert.rejects(call('exec', {matrixId:repair.id, repoId:result.workspaces[0].repoId, argv:['git','status']}), /Resume the paused Matrix/);
  event('Stop', 'investigation');
  event('UserPromptSubmit', 'resume');
  await call('activity', {...activity, state:'working'});
  assert.equal(rt.store.getMatrix(repair.id).activity?.state, 'working');
  assert.deepEqual(rt.overview().matrices.map(m=>m.id).sort(), [repair.id, investigation.id]);
});
