import assert from 'node:assert/strict';
import test from 'node:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { discoverRepository, git } from '../src/git.ts';
import { LocalRuntime } from '../src/local.ts';
import { inspectRepoFolder } from '../src/repo-creation.ts';
import { authorityState } from '../src/workspaces.ts';

function fixture(t: { after(fn: () => void): void }) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pararepo-repo-forms-')));
  const rt = new LocalRuntime(join(dir, 'state'));
  t.after(() => { rt.close(); rmSync(dir, { recursive: true, force: true }); });
  const commit = (cwd: string, label: string) => git(cwd, [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false',
    'commit', '--allow-empty', '-m', label,
  ]);
  return { dir, rt, commit };
}

test('repository registration distinguishes existing worktrees, nested projects and invalid paths', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pararepo-repo-resolution-')));
  const rt = new LocalRuntime(join(dir, 'state'));
  t.after(() => { rt.close(); rmSync(dir, {recursive:true,force:true}); });
  const create = (root: string) => {
    mkdirSync(root);
    git(root, ['init','-b','main']);
    git(root, ['config','user.name','Fixture']);
    git(root, ['config','user.email','fixture@example.invalid']);
    writeFileSync(join(root,'README.md'),'# Fixture\n');
    git(root,['add','README.md']);
    git(root,['commit','-m','First version']);
  };
  const repo = join(dir,'产品 A');
  const nested = join(repo,'nested');
  create(repo);
  create(nested);
  const linked = join(dir,'linked');
  git(repo,['worktree','add','-b','other',linked]);
  const alias = join(dir,'alias');
  symlinkSync(repo,alias,'dir');

  const typo = join(repo,'removed','project');
  assert.equal(discoverRepository(typo)?.root, repo);
  assert.equal(discoverRepository(typo,{existingOnly:true}), null);
  assert.throws(() => discoverRepository(join(repo,'.git'),{existingOnly:true}), /selected path is Git metadata/);
  const internals = join(repo, '.git', 'refs', 'tags');
  await assert.rejects(rt.begin({id:'metadata',title:'Metadata is not a new repository',repoPaths:[internals]}), /selected path is Git metadata/);
  assert.equal(existsSync(join(internals, '.git')), false);
  await assert.rejects(rt.begin({id:'bad',title:'Bad path',repoPaths:[repo,typo]}), /No identifiable repository/);
  assert.equal(authorityState(repo), null);
  await assert.rejects(rt.begin({id:'ambiguous',title:'Conflicting worktrees',repoPaths:[repo,linked]}), /different branches/);
  assert.equal(authorityState(repo), null);

  const started = await rt.begin({id:'valid',title:'Two projects',targetRef:'refs/heads/main',
    repoPaths:[repo,join(repo,'README.md'),alias,linked,nested]});
  assert.deepEqual(started.workspaces.map(w=>w.root).sort(), [repo,nested].sort());
  assert.equal((await rt.attach(linked)).id, started.workspaces.find(w=>w.root===repo)?.repoId);
  await assert.rejects(rt.attach(linked, 'refs/heads/other'), /already bound to refs\/heads\/main/);
  assert.equal(authorityState(repo)?.targetRef, 'refs/heads/main');

  const empty = join(dir, 'new product');
  mkdirSync(empty);
  const first = await rt.begin({id:'first',title:'First version',repoPaths:[empty]});
  assert.equal(first.workspaces[0].base, null);
  assert.equal(authorityState(empty)?.targetRef, 'refs/heads/main');
});

test('repository forms keep submodules and broken nested metadata separate from the enclosing checkout', async t => {
  const { dir, rt, commit } = fixture(t);
  const component = join(dir, 'component source');
  const product = join(dir, 'product');
  const checkout = join(dir, 'incomplete');
  git(dir, ['init', '-b', 'main', component]);
  commit(component, 'Component');
  git(dir, ['init', '-b', 'main', product]);
  git(product, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '--', component, 'packages/widget']);
  commit(product, 'Product with a pinned submodule');
  git(dir, ['clone', '--', product, checkout]);
  const uninitialised = join(checkout, 'packages', 'widget');
  const broken = join(checkout, 'another-project');
  mkdirSync(broken);
  mkdirSync(join(broken, '.git'));
  const dangling = join(checkout, 'removed-alias');
  symlinkSync(join(dir, 'missing'), dangling, 'dir');

  const args = { id: 'component-requirement', title: 'Change component', repoPaths: [uninitialised] };
  await assert.rejects(rt.trackRegistration('fixture', args, () => rt.begin(args)), /uninitialised submodule/);
  assert.equal(rt.overview().registrationIssues[0].kind, 'repository');
  assert.deepEqual(rt.overview().registrationIssues[0].repoIds, []);
  assert.throws(() => inspectRepoFolder(uninitialised), /uninitialised submodule/);
  await assert.rejects(rt.attach(broken), /Git metadata.*invalid or unavailable/);
  await assert.rejects(rt.attach(dangling), /link.*no accessible destination/);
  assert.equal(discoverRepository(join(dangling, 'new-file')), null);
  assert.equal(authorityState(checkout), null);
  assert.equal(rt.overview().matrices.length, 0);

  git(checkout, ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init']);
  const started = await rt.trackRegistration('fixture', args, () => rt.begin(args));
  assert.equal(started.workspaces[0].root, uninitialised);
  assert.equal(started.workspaces[0].base, git(component, ['rev-parse', 'HEAD']));
  assert.throws(() => discoverRepository(join(uninitialised, '.git'), { existingOnly: true }), /selected path is Git metadata/);
  assert.equal(authorityState(checkout), null);
  assert.equal(rt.overview().registrationIssues.length, 0);
});

test('repository forms resolve bare SHA-256, separate Git directories, shallow sparse and detached checkouts', async t => {
  const { dir, rt, commit } = fixture(t);
  const bare = join(dir, 'product256.git');
  git(dir, ['init', '--bare', '--object-format=sha256', '-b', 'main', bare]);
  const initial = await rt.begin({ id: 'empty-bare', title: 'Empty bare repository', repoPaths: [bare] });
  assert.equal(initial.workspaces[0].base, null);
  assert.equal(git(initial.workspaces[0].path, ['rev-parse', '--show-object-format']), 'sha256');
  commit(initial.workspaces[0].path, 'First SHA-256 commit');
  assert.match(git(initial.workspaces[0].path, ['rev-parse', 'HEAD']), /^[a-f0-9]{64}$/);
  assert.equal(authorityState(bare)?.observedHead, null);
  assert.equal(rt.repositoryAudit(initial.workspaces[0].repoId).originalCheckout, null);
  await assert.rejects(rt.attach(join(bare, 'objects')), /select the bare repository root/i);

  const product = join(dir, 'different working directory');
  const metadata = join(dir, 'metadata');
  git(dir, ['init', '-b', 'main', '--separate-git-dir', metadata, product]);
  mkdirSync(join(product, 'app'));
  writeFileSync(join(product, 'app', 'index.html'), '<h1>Product</h1>');
  mkdirSync(join(product, 'other'));
  writeFileSync(join(product, 'other', 'asset'), 'Source outside the sparse checkout');
  git(product, ['add', '.']);
  commit(product, 'Full source');
  commit(product, 'Second commit');
  assert.equal(discoverRepository(product, { existingOnly: true })?.commonDir, metadata);
  const alias = join(dir, '别名');
  symlinkSync(product, alias, 'dir');
  const separate = await rt.begin({ id: 'separate-git', title: 'Separate metadata', repoPaths: [product, alias, join(alias, 'app', 'index.html')] });
  assert.equal(separate.workspaces.length, 1);
  assert.equal(separate.workspaces[0].root, product);

  const sparse = join(dir, 'sparse');
  git(dir, ['clone', '--depth=1', '--single-branch', '--no-tags', '--', pathToFileURL(product).href, sparse]);
  git(sparse, ['sparse-checkout', 'set', 'app']);
  git(sparse, ['checkout', '--detach']);
  git(sparse, ['symbolic-ref', '--delete', 'refs/remotes/origin/HEAD']);
  assert.equal(git(sparse, ['rev-parse', '--is-shallow-repository']), 'true');
  assert.equal(existsSync(join(sparse, 'other', 'asset')), false);
  git(sparse, ['branch', 'also-main']);
  const task = { id: 'shallow-sparse', title: 'Shallow sparse checkout', repoPaths: [sparse] };
  await assert.rejects(rt.begin(task), /choose an existing product branch/);
  assert.equal(authorityState(sparse), null);
  git(sparse, ['branch', '-D', 'also-main']);
  git(sparse, ['branch', 'pararepo-peer/private']);
  assert.deepEqual(rt.baselineChoices(sparse).map(choice => choice.targetRef), ['refs/heads/main']);
  const started = await rt.begin(task);
  assert.equal(started.workspaces[0].base, git(product, ['rev-parse', 'HEAD']));
  assert.equal(authorityState(sparse)?.targetRef, 'refs/heads/main');
});

test('repository forms recover a moved registered checkout without changing its source or losing task edits', async t => {
  const { dir, rt, commit } = fixture(t);
  for (const mode of ['recorded', 'legacy']) {
    const product = join(dir, mode);
    const original = join(dir, mode + '-checkout');
    const moved = join(dir, mode + '-moved');
    git(dir, ['init', '-b', 'main', product]);
    commit(product, 'Stable baseline');
    git(product, ['worktree', 'add', '--detach', original]);
    const args = { id: mode, title: 'Existing task', repoPaths: [original] };
    const started = await rt.begin(args);
    const binding = started.workspaces[0];
    writeFileSync(join(binding.path, 'local-edit'), 'Must survive');
    if (mode === 'legacy') rt.db.prepare('DELETE FROM root_identities WHERE repo=?').run(binding.repoId);
    git(product, ['worktree', 'move', original, moved]);

    const resumed = await rt.begin({ ...args, repoPaths: [moved] });
    assert.equal(resumed.workspaces[0].path, binding.path);
    assert.equal(rt.assertBound(args.id, binding.repoId).root, moved);
    assert.equal(existsSync(join(binding.path, 'local-edit')), true);
    const next = await rt.begin({ id: mode + '-next', title: 'Next task', repoPaths: [moved, product] });
    assert.equal(next.workspaces.length, 1);
    assert.equal(next.workspaces[0].repoId, binding.repoId);
    assert.equal(next.workspaces[0].base, binding.base);
    assert.equal(rt.store.getRepo(binding.repoId).trustedHead, binding.base);
    const copied = join(dir, mode + '-copy');
    cpSync(product, copied, { recursive: true });
    await assert.rejects(rt.attach(copied), /different Git store/);
    assert.equal(rt.root(binding.repoId).cwd, moved);
  }
});
