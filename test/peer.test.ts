import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LocalRuntime } from '../src/local.ts';
import { allowPeerSources, makePeerResolver, pairPeer, PeerClient } from '../src/peer.ts';
import { makeSharedOperations } from '../src/remote-ops.ts';
import { startServer } from '../src/server.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      ...args,
    ],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
test('one machine pairing automatically discovers a new authorised checkout and delivers to its native worktree', async (t) => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'pararepo-pair-')));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const hub = join(tmp, 'product.git '),
    clientDir = join(tmp, 'developer'),
    receiverRoot = join(tmp, 'allowed'),
    receiverDir = join(receiverRoot, 'product'),
    clientHome = join(tmp, 'client-home');
  git(tmp, 'init', '--bare', '-b', 'main', hub);
  git(tmp, 'clone', hub, clientDir);
  mkdirSync(join(clientDir, 'test'));
  writeFileSync(join(clientDir, 'index.html'), '<h1>Before</h1>');
  writeFileSync(
    join(clientDir, 'test', 'pararepo.fork.mjs'),
    "import fs from 'node:fs';if(!fs.readFileSync('index.html','utf8').includes('After'))process.exit(1);",
  );
  writeFileSync(
    join(clientDir, 'test', 'pararepo.integration.mjs'),
    "import fs from 'node:fs'; if(!fs.readFileSync('index.html','utf8').includes('After'))process.exit(1);fs.copyFileSync('index.html',process.env.PARAREPO_OUTPUT_DIR+'/result.html')",
  );
  git(clientDir, 'add', '.');
  git(clientDir, 'commit', '-m', 'Initial fixture');
  git(clientDir, 'push', 'origin', 'HEAD:main');
  git(clientDir, 'checkout', '--detach');
  git(clientDir, 'update-ref', '--no-deref', '-d', 'refs/remotes/origin/HEAD');
  mkdirSync(receiverRoot);
  git(tmp, 'clone', hub, receiverDir);
  const brokenRemote = join(receiverRoot, 'a-unavailable-destination');
  git(tmp, 'init', '-b', 'main', brokenRemote);
  git(brokenRemote, 'remote', 'add', 'origin', join(tmp, 'removed.git'));
  const brokenCheckout = join(receiverRoot, 'b-unreadable-checkout');
  mkdirSync(brokenCheckout);
  writeFileSync(join(brokenCheckout, '.git'), 'gitdir: /nonexistent/pararepo-fixture\n');
  const rt = new LocalRuntime(join(tmp, 'receiver-home'));
  t.after(() => rt.close());
  const pairing = makePeerResolver(rt);
  const shared = makeSharedOperations({
    store: rt.store,
    stateRoot: rt.home,
    getLocalRepo: (id) => {
      const r = rt.root(id);
      return r.shared ? { cwd: r.cwd, binding: JSON.parse(r.shared), profileDigest: r.profile } : null;
    },
  });
  const token = randomBytes(32).toString('hex');
  const server = await startServer({
    operations: [...pairing.operations, ...shared.operations],
    overview: () => ({}),
    writeToken: token,
    handler: (n, a, c) =>
      pairing.operations.some((x) => x.name === n) ? pairing.handler(n, a, c) : shared.handler(n, a, c),
  });
  t.after(() => server.close());
  await pairPeer(clientHome, { url: server.url, token });
  assert.equal(statSync(join(clientHome, 'peer-connection.json')).mode & 0o077, 0);
  const peer = new PeerClient(clientHome);
  t.after(() => peer.close());
  const session = 'codex:paid-project',
    args = { id: 'redesign', title: 'Change heading', goal: 'Read the new heading', repoPaths: [clientDir],
      display: {module:'工作台',name:'页面标题'},
      contract: {scope:'Page heading', acceptance:'Heading shows the requested wording'} };
  await assert.rejects(peer.route('pararepo_begin', args, session), /not authorised/i);
  allowPeerSources(rt, receiverRoot);
  const duplicate = join(receiverRoot, 'second-valid-checkout');
  git(tmp, 'clone', hub, duplicate);
  await assert.rejects(peer.route('pararepo_begin', args, session), /more than one receiving checkout/i);
  assert.equal(rt.store.getOverview().repos.length, 0);
  rmSync(duplicate, { recursive: true });
  const begin = await peer.route('pararepo_begin', args, session);
  assert.equal(begin.handled, true);
  assert.deepEqual((begin.value as {matrix:{display:unknown}}).matrix.display, args.display);
  assert.deepEqual(rt.store.getMatrix(args.id).display, args.display);
  const [binding] = peer.lookup(session);
  assert.equal(rt.store.getOverview().repos.length, 1);
  assert.notEqual(binding.worktreePath, clientDir);
  assert.equal((await peer.route('pararepo_begin', args, session)).handled, true);
  git(clientDir, 'checkout', 'main');
  const base = git(clientDir, 'rev-parse', 'HEAD');
  const entry = join(tmp, 'client-current');
  const snapshots = join(tmp, 'client-snapshots');
  const bundle = join(snapshots, base);
  const snapshot = join(bundle, 'source');
  mkdirSync(snapshot, { recursive: true });
  symlinkSync(snapshot, entry, 'dir');
  writeFileSync(join(tmp, 'CANONICAL.json'), JSON.stringify({ schema_version: 2, canonical_entry: 'developer',
    canonical_target_relative: 'developer', git_common_dir_relative: 'developer/.git', identity: { branch_observed: 'main' },
    stable_source_entry_relative: 'client-current', workflow_registry_relative: 'client-registry.json' }));
  writeFileSync(join(tmp, 'client-registry.json'), JSON.stringify({ schema_version: 1, workspace_root: tmp,
    git_common_dir: join(clientDir, '.git'), resources_root: clientDir, resources_branch: 'main', stable_entry: entry, snapshots_root: snapshots }));
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const sourceId = digest(base);
  const manifest = JSON.stringify({ schema_version: 1, source_id: sourceId, git: { commit: base, dirty: false } });
  writeFileSync(join(bundle, 'SOURCE_MANIFEST.json'), manifest);
  writeFileSync(join(bundle, 'STABLE.json'), JSON.stringify({ schema_version: 1, commit: base, source_root: snapshot,
    source_id: sourceId, source_manifest_sha256: digest(manifest) }));
  assert.equal((await peer.route('pararepo_begin', { ...args, repoPaths: [clientDir, entry] }, session)).handled, true);
  assert.equal(peer.lookup(session)[0].worktreePath, binding.worktreePath);
  await peer.route('pararepo_revise', {matrixId:args.id, revision:1, reason:'Confirmed wording',
    display:{module:'工作台',name:'更新页头'},
    contract:{scope:'Page heading',acceptance:'Heading reads After'}}, session);
  const context = await peer.route('pararepo_context', {matrixId:args.id}, session);
  assert.deepEqual((context.value as {matrix:{display:unknown}}).matrix.display, {module:'工作台',name:'更新页头'});
  assert.deepEqual(rt.store.getMatrix(args.id).display, {module:'工作台',name:'更新页头'});
  assert.equal(rt.store.getMatrix(args.id).revision, 2);
  assert.equal(rt.store.getMatrix(args.id).contract?.acceptance, 'Heading reads After');
  writeFileSync(join(binding.worktreePath, 'index.html'), '<h1>After</h1>');
  assert.equal(readFileSync(join(clientDir, 'index.html'), 'utf8'), '<h1>Before</h1>');
  const scope = { matrixId: 'redesign', repoId: binding.repoId };
  assert.equal((await peer.route('pararepo_submit', { ...scope, paths: ['index.html'] }, session)).handled, true);
  await peer.route('pararepo_receive', { repoId: binding.repoId, key: 'ordered-accept' }, session);
  await assert.rejects(peer.route('pararepo_begin', { ...args, id: 'unmatched-snapshot', repoPaths: [entry] }, session),
    /shared branch differs from the selected stable snapshot/);
  assert.equal(rt.store.getOverview().matrices.some(m => m.id === 'unmatched-snapshot'), false);
  const finish = () => peer.route('pararepo_finish', { matrixId: 'redesign' }, session);
  const later = join(binding.worktreePath, 'later.txt');
  writeFileSync(later, 'work added after acceptance');
  await assert.rejects(finish(), error => (error as {code:string}).code === 'unsubmitted_changes');
  git(binding.worktreePath, 'add', 'later.txt');
  await assert.rejects(finish(), error => (error as {code:string}).code === 'unsubmitted_changes');
  const submitted = git(binding.worktreePath, 'rev-parse', 'HEAD');
  git(binding.worktreePath, 'commit', '-m', 'Later work');
  await assert.rejects(finish(), /differs from its accepted candidate/);
  assert.equal(rt.store.getMatrix('redesign').stage, 'accepted');
  git(binding.worktreePath, 'branch', 'retained-later-work');
  git(binding.worktreePath, 'reset', '--keep', submitted);
  const final = await finish();
  assert.equal(final.handled, true);
  const result = final.value as { outputs: { path: string }[] };
  assert.match(readFileSync(result.outputs[0].path, 'utf8'), /<h1>After<\/h1>/);
  assert.equal(rt.store.getMatrix('redesign').stage, 'delivered');
  assert.ok(peer.delivery(session)?.text.includes(result.outputs[0].path));
  await peer.route('pararepo_retire', { matrixId: 'redesign' }, session);
  assert.equal(existsSync(binding.worktreePath), false);
  const replay = (await finish()).value as { matrix: {stage:string}; outputs: {path:string}[] };
  assert.equal(replay.matrix.stage, 'retired');
  assert.deepEqual(replay.outputs, result.outputs);
  assert.equal(git(clientDir, 'show', 'retained-later-work:later.txt'), 'work added after acceptance');
  assert.equal(git(hub, 'show', 'main:index.html'), '<h1>After</h1>');
});
