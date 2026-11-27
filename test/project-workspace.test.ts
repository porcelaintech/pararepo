import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { git } from '../src/git.ts';
import { codexProjectRepository } from '../src/hosts/codex-project.ts';
import { LocalRuntime } from '../src/local.ts';
import { localProjectControls } from '../src/project-controls.ts';
import { selectRepositorySource } from '../src/project-workspace.ts';
import { inspectRepoFolder } from '../src/repo-creation.ts';
import { decodeOverview, workspaceSections } from '../ui/src/overview.ts';
import { projectTreeItems } from '../ui/src/project-tree-data.ts';

test('a declared project root gives the existing repo and its tasks one product identity', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pararepo-project-workspace-')));
  const root = join(dir, 'demo');
  const main = join(root, 'repo', 'main-worktree');
  const source = join(root, 'resources');
  const mirror = join(dir, 'codex-project');
  mkdirSync(main, { recursive: true });
  mkdirSync(mirror);
  git(main, ['init', '-b', 'historical']);
  git(main, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'Historical source']);
  git(main, ['worktree', 'add', '-b', 'codex/resources-base', source]);
  git(source, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'Product source']);
  const sourceCommit = git(source, ['rev-parse', 'HEAD']);
  const targetRef = 'refs/heads/codex/resources-base';
  const rt = new LocalRuntime(join(dir, 'state'));
  t.after(() => { rt.close(); rmSync(dir, { recursive: true, force: true }); });
  const existing = await Promise.all([1, 2, 3].map(async i =>
    await rt.begin({ id: 'existing-' + i, title: 'Existing task ' + i, repoPaths: [main], targetRef })
  ));
  const { repoId } = existing[0].workspaces[0];
  assert.equal(rt.overview().repos.find(repo => repo.id === repoId)?.name, 'main-worktree');
  // Simulate a ledger created before Git common directories were recorded.
  rt.db.prepare('DELETE FROM root_identities WHERE repo=?').run(repoId);

  const manifest = { schema_version: 2, canonical_entry: 'current', canonical_target_relative: 'resources',
    git_common_dir_relative: 'repo/main-worktree/.git', identity: { branch_observed: 'codex/resources-base' } };
  const manifestPath = join(root, 'CANONICAL.json');
  writeFileSync(join(root, 'README.md'), '# Demo 当前维护入口\n');
  symlinkSync('resources', join(root, 'current'), 'dir');
  writeFileSync(manifestPath, JSON.stringify(manifest));
  symlinkSync(source, join(mirror, 'demo-current'), 'dir');
  writeFileSync(join(mirror, 'CANONICAL_REPO.json'), JSON.stringify({
    schema_version: 1, canonical_entry: 'demo-current', git_common_dir: join(main, '.git'), branch_observed: 'codex/resources-base',
  }));

  const view = decodeOverview(rt.overview());
  const repo = view.repos.find(item => item.id === repoId)!;
  assert.equal(repo.name, 'Demo');
  assert.equal(repo.trustedHead, sourceCommit);
  const tree = projectTreeItems(view.projects ?? [], view.repos);
  assert.deepEqual(tree.items[tree.items[tree.root].children![0]], { name: 'Demo', repoId });
  assert.deepEqual(workspaceSections(repo, view.matrices.filter(matrix => matrix.repoIds.includes(repoId))).development
    .map(matrix => matrix.id).sort(), ['existing-1', 'existing-2', 'existing-3']);
  assert.equal(rt.store.getRepo(repoId).name, 'main-worktree');
  assert.deepEqual(codexProjectRepository({ host: 'codex', cwd: mirror }), { repoPaths: [root], targetRef });
  const draft = inspectRepoFolder(root);
  assert.deepEqual({ folder: draft.folder, name: draft.name, kind: draft.kind }, { folder: root, name: 'Demo', kind: 'existing' });
  assert.deepEqual(rt.baselineChoices(root).map(choice => choice.targetRef), [targetRef]);
  await assert.rejects(rt.attach(root, 'refs/heads/historical'), /canonical checkout does not match/);

  const next = await rt.begin({ id: 'next', title: 'New task at project root', repoPaths: [root, source] });
  assert.equal(next.workspaces.length, 1);
  assert.equal(next.workspaces[0].repoId, repoId);
  assert.equal(next.workspaces[0].base, sourceCommit);
  assert.notEqual(next.workspaces[0].path, source);
  assert.equal(existsSync(join(root, '.git')), false);
  for (const item of existing) assert.deepEqual(rt.bindings(item.matrix.id), item.workspaces);

  const nested = join(root, 'independent');
  mkdirSync(nested);
  git(nested, ['init', '-b', 'main']);
  const other = await rt.attach(nested);
  assert.notEqual(other.id, repoId);
  assert.equal(rt.overview().repos.find(item => item.id === other.id)?.name, 'independent');
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, canonical_target_relative: 'independent' }));
  await assert.rejects(rt.attach(root), /canonical source is unavailable/);
});

test('a documented project around one checkout reuses the registered repository across intake and the sidebar', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pararepo-project-wrapper-')));
  const root = join(dir, '平行工作台');
  const app = join(root, 'app');
  const sources = join(app, 'Sources');
  const linked = join(dir, 'development');
  const alias = join(dir, 'project-alias');
  const rt = new LocalRuntime(join(dir, 'state'));
  t.after(() => { rt.close(); rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(sources, { recursive: true });
  git(app, ['init', '-b', 'main']);
  writeFileSync(join(sources, 'main.swift'), 'print("Hello")\n');
  git(app, ['add', 'Sources']);
  git(app, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-m', 'Product source']);
  assert.equal(selectRepositorySource(root).repo, null);
  const initial = await rt.begin({ id: 'legacy', title: 'Existing app task', repoPaths: [app] });
  const binding = initial.workspaces[0];
  const { repoId } = binding;
  assert.equal(rt.overview().repos[0].name, 'app');
  rt.db.prepare('DELETE FROM root_identities WHERE repo=?').run(repoId);
  rt.catalog.create('已分组', [repoId], new Set([repoId]));
  writeFileSync(join(root, '下一正式版本需求记录.md'), '# 产品需求\n');
  git(app, ['worktree', 'add', '--detach', linked]);
  symlinkSync(root, alias, 'dir');

  for (const selected of [root, app, sources, join(alias, 'app', 'Sources'), linked]) {
    const repo = selectRepositorySource(selected).repo;
    assert.equal(repo?.commonDir, join(app, '.git'));
    assert.equal(repo?.head, binding.base);
    assert.equal(inspectRepoFolder(selected).name, '平行工作台');
  }
  assert.deepEqual(codexProjectRepository({ host: 'codex', cwd: root }), { repoPaths: [root] });
  rt.observeIntakeTool('codex:wrapper', 1, root);
  rt.observeIntakeTool('codex:wrapper', 2, linked);
  assert.deepEqual(rt.db.prepare('SELECT repo FROM intake_turns WHERE session=? ORDER BY prompt').all('codex:wrapper')
    .map(row => row.repo), [repoId, repoId]);
  const view = decodeOverview(rt.overview());
  const repo = view.repos.find(item => item.id === repoId)!;
  assert.equal(repo.name, '平行工作台');
  assert.equal(repo.trustedHead, binding.base);
  assert.equal(view.repos.length, 1);
  const tree = projectTreeItems(view.projects ?? [], view.repos);
  assert.ok(Object.values(tree.items).some(item => item.repoId === repoId && item.name === '平行工作台'));
  assert.deepEqual(view.projects?.[0].repoIds, [repoId]);
  assert.equal(workspaceSections(repo, view.matrices).development[0].id, initial.matrix.id);

  const controls = localProjectControls(rt, async () => new Set([repoId]), { folder: async () => alias, files: async () => [] });
  const draft = await controls('choose-folder', {}) as ReturnType<typeof inspectRepoFolder>;
  assert.equal(draft.kind, 'existing');
  assert.equal(draft.folder, root);
  assert.deepEqual(await controls('confirm-repo', { token: draft.token }), {
    repoId, name: '平行工作台', source: binding.base,
  });
  const next = await rt.begin({ id: 'next', title: 'New project task', repoPaths: [root, sources, linked] });
  assert.equal(next.workspaces.length, 1);
  assert.equal(next.workspaces[0].repoId, repoId);
  assert.deepEqual(rt.bindings(initial.matrix.id), [binding]);
  assert.equal(rt.sight(join(root, 'app'))?.root, app);
  assert.equal(rt.sight(root)?.root, app);
  assert.equal(rt.overview().repos.length, 1);
  assert.equal(existsSync(join(root, '.git')), false);
  assert.deepEqual(git(next.workspaces[0].path, ['ls-tree', '--name-only', 'HEAD']).split('\n'), ['Sources']);

  const independent = join(root, 'independent');
  git(root, ['init', '-b', 'main', independent]);
  assert.equal(selectRepositorySource(root).repo, null);
  assert.notEqual((await rt.attach(independent)).id, repoId);
  assert.equal((await rt.attach(app)).id, repoId);
  renameSync(independent, join(dir, 'independent'));
  symlinkSync(join(dir, 'independent'), independent, 'dir');
  assert.equal(selectRepositorySource(root).repo, null);
});

test('dashboard reads use the observed project name without inspecting its parent again', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(),'pararepo-cached-label-')));
  const wrapper=join(dir,'Project'),repo=join(wrapper,'source');
  mkdirSync(repo,{recursive:true});
  writeFileSync(join(wrapper,'README.md'),'# Project');
  git(repo,['init','-qb','main']);
  git(repo,['-c','user.name=Fixture','-c','user.email=fixture@localhost','-c','commit.gpgsign=false','commit','--allow-empty','-qm','base']);
  const rt=new LocalRuntime(join(dir,'state'));
  t.after(()=>{rt.close();rmSync(dir,{recursive:true,force:true});});
  const bound=await rt.attach(repo);
  assert.equal(rt.overview({discoverLabels:false}).repos.find(r=>r.id===bound.id)?.name,'Project');
  mkdirSync(join(wrapper,'sibling'));
  // A passive read keeps the observed identity until the repository is revisited.
  assert.equal(rt.overview({discoverLabels:false}).repos.find(r=>r.id===bound.id)?.name,'Project');
  await rt.attach(repo);
  assert.equal(rt.overview({discoverLabels:false}).repos.find(r=>r.id===bound.id)?.name,'source');
});
