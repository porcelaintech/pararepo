import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { inspectDeepSeekHost, installDeepSeekHost, prepareDeepSeekBundle, uninstallDeepSeekHost } from '../src/hosts/deepseek/install.ts'
import { createHostManager } from '../src/hosts/manager.ts'
import { SessionDiscovery } from '../src/discovery.ts'
import { DatabaseSync } from 'node:sqlite'
import { attach, normalizeTool } from '../src/hosts/deepseek/bundle/index.js'

const fixtures = fileURLToPath(new URL('../src/hosts/deepseek/fixtures/', import.meta.url))
const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
test('DeepSeek retains native operation identity and exposes explicit mutation paths', () => {
  assert.deepEqual(normalizeTool('str_replace_editor', { command: 'create', path: '/a/b' }), { tool_name: 'Edit', tool_input: { file_path: '/a/b' } })
  assert.equal(normalizeTool('str_replace_editor', { command: 'view' }).tool_name, 'Read')
  assert.equal(normalizeTool('terminal_send', { text: 'echo 1' }).tool_name, 'Bash')
  assert.equal(normalizeTool('apply_patch', { input: 'patch' }).tool_input.command, 'patch')
  assert.equal(normalizeTool('mcp__pararepo__pararepo_begin').tool_name, 'mcp__pararepo__pararepo_begin')
})

test('DeepSeek leaves foreign tool permissions and results with the host even when its observer is unavailable', async () => {
  const callbacks = new Map<string, Function>();
  const agent = {session:{id:'observer'}};
  const ctx = {on:(name:string, cb:Function) => callbacks.set(name, cb), systemPrompt:{section:() => {}},
    workingDirectory:{get:() => '/repo'}, logger:{warn:() => {}}};
  const observed: Record<string, unknown>[] = [];
  attach(ctx, async (event:Record<string, unknown>) => {
    observed.push(event);
    throw Error('observer unavailable');
  });
  const pre = callbacks.get('tools/pre-execute')!;
  const post = callbacks.get('tools/post-execute')!;
  const observe = callbacks.get('tools/result')!;
  const hostOutcome = {kind:'ask', reason:'host policy'};
  const result = {content:[]};
  const accepted = {kind:'accept'};
  for (const name of ['bash', 'write', 'read', 'mcp__reui__get_component']) {
    const exec = {agent, name, arguments:{file_path:'/repo/result', command:'private arguments'}};
    assert.equal(await pre(exec, () => hostOutcome), hostOutcome);
    assert.equal(await post(exec, result, () => accepted), accepted);
    assert.deepEqual(observed, []);
  }
  assert.equal(observe({agent, name:'write', arguments:{file_path:'/repo/result'}}, result), undefined);
  assert.deepEqual(observed.map(event => event.hook_event_name), ['PostToolUse']);
  assert.equal((await pre({agent, name:'mcp__pararepo__pararepo_begin', arguments:{}}, () => hostOutcome)).kind, 'deny');
  await callbacks.get('agent/created')!({agent, source:'startup'});
  callbacks.get('session/event')!(agent.session, {type:'user/message', data:{id:'turn', source:{kind:'user'}}});
  assert.equal(await callbacks.get('agent/turn-stopping')!({agent}), undefined);
});

test('the DeepSeek adapter registers lifecycle callbacks without a global permission guard',()=>{
  const events:string[]=[]
  attach({systemPrompt:{section:()=>{}},on:(name:string)=>events.push(name)},async()=>({}))
  assert.ok(events.includes('agent/created'))
  assert.ok(events.includes('agent/turn-stopping'))
})

test('DeepSeek reports a committed end for the actual user prompt without steering the agent', async () => {
  const callbacks = new Map<string, Function>();
  const observed: Record<string, unknown>[] = [];
  const agent = { session: { id: 'deepseek-end' } };
  attach({
    on: (name: string, cb: Function) => callbacks.set(name, cb),
    systemPrompt: { section: () => {} }, workingDirectory: { get: () => '/repo' },
  }, async (event: Record<string, unknown>) => { observed.push(event); return {}; });
  await callbacks.get('agent/created')!({ agent, source: 'startup' });
  const event = callbacks.get('session/event')!;
  event(agent.session, { type: 'user/message', data: { id: 'prompt', source: { kind: 'user' } } });
  event(agent.session, { type: 'user/message', data: { id: 'notice', source: { kind: 'system' } } });
  const result = {kind:'success'};
  assert.equal(callbacks.get('tools/result')!({agent, name:'read', arguments:{}}, result), undefined);
  assert.deepEqual(observed.at(-1), {hook_event_name:'PostToolUse', session_id:'deepseek-end',
    cwd:'/repo', turn_id:'prompt',tool_name:'Read'});
  event(agent.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } });
  await wait(0);
  assert.deepEqual(observed.at(-1), { hook_event_name: 'Stop', session_id: 'deepseek-end',
    cwd: '/repo', turn_id: 'prompt', pararepo_observed_end: true, interrupted: true });
});

test('DeepSeek installer creates an immutable dependency-free bundle and preserves existing installation data', t => {
  const root = mkdtempSync(join(tmpdir(), 'pp-dsh-package-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const input = { directory: join(root, 'bundle'), nodePath: process.execPath, cliPath, pararepoHome: join(root, 'product') }
  assert.equal(prepareDeepSeekBundle(input), prepareDeepSeekBundle(input))
  assert.equal(JSON.parse(readFileSync(join(input.directory, 'runtime.json'), 'utf8')).nodePath, process.execPath)
  assert.match(readFileSync(join(input.directory, 'cordis.patch.yml'), 'utf8'), /serverName: pararepo/)
  const locale = join(input.directory, 'locale/zh.json')
  const expectedLocale = readFileSync(locale, 'utf8')
  const englishLocale = readFileSync(join(input.directory, 'locale/en.json'), 'utf8')
  const chineseLocale = '{ "meta": { "title": "Pararepo", "description": "将当前会话绑定到需求工作副本，在本轮结束前核对交付。" } }\n'
  writeFileSync(locale, expectedLocale === englishLocale ? chineseLocale : englishLocale)
  prepareDeepSeekBundle(input)
  assert.equal(readFileSync(locale, 'utf8'), expectedLocale)
  writeFileSync(locale, 'custom locale')
  assert.throws(() => prepareDeepSeekBundle(input), /differ/)
  assert.equal(readFileSync(locale, 'utf8'), 'custom locale')
  writeFileSync(locale, expectedLocale)
  const index = join(input.directory, 'index.js')
  writeFileSync(index, 'other installation')
  assert.throws(() => prepareDeepSeekBundle(input), /differ/)
  assert.equal(readFileSync(index, 'utf8'), 'other installation')
})

test('desktop setup picks the app launcher over a same-name CLI and returns actionable errors', async t => {
  const home = mkdtempSync(join(tmpdir(), 'pp-dsh-launchers-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const standalone = join(home, 'bin/dsh')
  const desktop = join(home, 'Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh')
  const launcher = (file: string, diagnostic: string) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, '#!/bin/sh\necho "' + diagnostic + '" >&2\nexit 1\n', { mode: 0o755 })
  }
  launcher(standalone, 'profile managed exclusively by the Electron application')
  launcher(desktop, 'Open DeepSeek Harness Desktop once')
  const options = { home, stateRoot: join(home, 'state'), nodePath: process.execPath, cliPath }
  const manager = createHostManager(options)
  await assert.rejects(manager.connect('deepseek'), { code: 'deepseek_desktop_uninitialized' })
  const cliOnly = createHostManager({ ...options, hostPaths: { deepseek: standalone } })
  await assert.rejects(cliOnly.connect('deepseek'), { code: 'deepseek_desktop_launcher_required' })
  launcher(desktop, 'unrecognized host diagnostic')
  await assert.rejects(manager.connect('deepseek'), { code: 'deepseek_plugin_change_failed' })
})

test('uninitialized official Desktop profile reports a human-readable prerequisite and remains safely retryable', {
  skip: !process.env.PARAREPO_DSH_BIN,
}, t => {
  const root = mkdtempSync(join(tmpdir(), 'pp-dsh-unused-desktop-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'os-home')
  mkdirSync(home)
  const settings = { executable: process.env.PARAREPO_DSH_BIN!, profile: 'desktop', hostHome: home, dshHome: join(root, 'dsh-home'), nodePath: process.execPath, cliPath, directory: join(root, 'bundle') }
  for (let i = 0; i < 2; i++) {
    assert.throws(() => installDeepSeekHost(settings), {
      code: 'deepseek_desktop_uninitialized',
      message: /打开一次.*初始化后完全退出/u,
    })
    assert.equal(inspectDeepSeekHost(settings), 'absent')
    assert.equal(prepareDeepSeekBundle(settings), settings.directory)
  }
  const desktopProfile = join(settings.dshHome, 'profiles', 'desktop')
  mkdirSync(desktopProfile, { recursive: true })
  writeFileSync(join(desktopProfile, 'package.json'), '{}')
  const lock = join(desktopProfile, 'package.json.lock')
  writeFileSync(lock, process.pid + '\n')
  assert.throws(() => installDeepSeekHost(settings), { code: 'deepseek_desktop_busy' })
  assert.equal(inspectDeepSeekHost(settings), 'absent')
  assert.equal(readFileSync(lock, 'utf8'), process.pid + '\n')
})

test('installed DeepSeek SDK uses real Pararepo MCP to bind, edit, accept and return the result in its original session', {
  skip: !process.env.PARAREPO_DSH_BIN, timeout: 190_000,
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pp-dsh-native-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const original = join(root, 'original')
  mkdirSync(home)
  mkdirSync(join(original, 'test'), { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-C', original, ...args], { stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Pararepo native test')
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'commit.gpgsign', 'false')
  const check = "import fs from 'node:fs'; if(fs.readFileSync('result.txt','utf8')!=='accepted\\n')process.exit(1);"
  writeFileSync(join(original,'test','pararepo.fork.mjs'), check)
  writeFileSync(join(original,'test','pararepo.integration.mjs'), check + "fs.writeFileSync(process.env.PARAREPO_OUTPUT_DIR+'/result.html','<p>accepted</p>')")
  git('add', 'test')
  git('commit', '-qm', 'Initial product')
  writeFileSync(join(original, 'unfinished'), 'preserved\n')
  const profile = join(root, 'dsh')
  const executable = process.env.PARAREPO_DSH_BIN!
  const report = join(root, 'result.json')
  const state = join(root, 'state')
  const discovery = new SessionDiscovery(state)
  try { discovery.install() } finally { discovery.close() }
  const options = { executable, profile: 'sdk-minimal', dshHome: profile, hostHome: home, nodePath: process.execPath, cliPath, directory: join(root, 'bundle'), pararepoHome: state }
  assert.equal(inspectDeepSeekHost(options), 'absent')
  installDeepSeekHost(options)
  assert.equal(inspectDeepSeekHost(options), 'present')
  installDeepSeekHost(options)
  const profileManifest = join(profile, 'profiles', 'sdk-minimal', 'package.json')
  const bundles = () => JSON.parse(readFileSync(profileManifest, 'utf8')).dsh.profile.bundles
  assert.equal(bundles().filter((name: string) => name === '@pararepo/deepseek-host').length, 1)
  const overlay = join(root, 'proof.yml')
  writeFileSync(overlay, [
    '- insert:', '    - id: proof-probe', '      name: ' + JSON.stringify(join(fixtures, 'native-probe.mjs')), '      config:',
    '        original: ' + JSON.stringify(original), '        report: ' + JSON.stringify(report),
    '- id: tool-fs', '  config:', '    read: true', '    write: true', '    edit: true', '    applyPatch: true', '',
  ].join('\n'))
  const child = spawn(executable, ['--profile', 'sdk-minimal', '--patch', overlay], { cwd: original, env: { PATH: process.env.PATH, HOME: home, DSH_HOME: profile }, stdio: ['pipe','pipe','pipe'] })
  let diagnostics = ''
  child.stdout.on('data', () => {})
  child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-1800) })
  const closed = once(child, 'close')
  try {
    for (let i = 0; i < 200 && child.exitCode === null && !existsSync(report); i++) await wait(100)
    assert.ok(existsSync(report), 'native fixture did not finish: ' + diagnostics)
    const actual = JSON.parse(readFileSync(report, 'utf8'))
    assert.ifError(actual.error)
    assert.equal(actual.before, original)
    assert.notEqual(actual.after, original)
    for (const key of ['nativeRead', 'redacted', 'changed', 'originalPreserved', 'contextMatched', 'checkBound', 'delivered']) assert.equal(actual[key], true, key)
    assert.equal(existsSync(join(original, 'unexpected.txt')), false)
    assert.equal(readFileSync(join(original, 'unfinished'), 'utf8'), 'preserved\n')
    assert.equal(readFileSync(join(original, 'result.txt'), 'utf8'), 'accepted\n')
    const db = new DatabaseSync(join(state, 'host-sessions.sqlite'), { readOnly: true })
    try {
      const recorded = db.prepare('SELECT turn_id FROM host_sessions WHERE host=? AND session_id=?').get('deepseek', 'pararepo-native-fixture')
      assert.equal(recorded?.turn_id, actual.userInputId)
    } finally { db.close() }
  } finally {
    child.stdin.end()
    const timer = setTimeout(() => child.kill(), 2500)
    try { await closed } finally { clearTimeout(timer) }
  }
  uninstallDeepSeekHost(options)
  assert.equal(bundles().includes('@pararepo/deepseek-host'), false)
  assert.equal(inspectDeepSeekHost(options), 'absent')
  uninstallDeepSeekHost(options)
})

test('DeepSeek binds the workspace only after a successful explicit Pararepo selection', async () => {
  const callbacks = new Map<string, Function>();
  let cwd = '/project';
  const agent = {session:{id:'one'}};
  const ctx = {systemPrompt:{section:() => {}}, on:(name:string, fn:Function) => callbacks.set(name, fn),
    workingDirectory:{get:() => cwd, set:async (_agent:unknown, path:string) => (cwd=path)}};
  attach(ctx, async (event:{hook_event_name:string}) => event.hook_event_name === 'SessionStart'
    ? {pararepo_matrix:'animation', pararepo_repository:'/project', pararepo_worktree:'/task'} : {});
  const post = callbacks.get('tools/post-execute')!;
  const pre = callbacks.get('tools/pre-execute')!;
  const selection = {name:'mcp__pararepo__pararepo_begin', agent, arguments:{id:'animation'}};
  const edit = {name:'apply_patch', agent, arguments:{input:'patch'}};
  const accept = () => ({kind:'accept'});
  assert.equal((await pre(selection, () => ({kind:'allow'}))).kind, 'allow');
  await post(selection, {isError:true}, accept);
  await post(selection, {}, () => ({kind:'block'}));
  await pre(edit, () => assert.equal(cwd, '/project'));
  await post(selection, {}, accept);
  await pre(edit, () => assert.equal(cwd, '/task'));
  cwd = '/another-project';
  await callbacks.get('agent/created')!({agent, source:'resume'});
  await pre(edit, () => assert.equal(cwd, '/another-project'));
  const context = {name:'mcp__pararepo__pararepo_context', agent, arguments:'{"matrixId":"animation"}'};
  await post(context, {}, accept);
  assert.equal(cwd, '/task');
});
