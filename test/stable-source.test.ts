import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { git } from '../src/git.ts';
import { LocalRuntime } from '../src/local.ts';
import { selectRepositorySource } from '../src/project-workspace.ts';
import { localProjectControls } from '../src/project-controls.ts';
import { inspectRepoFolder } from '../src/repo-creation.ts';
import { authorityState } from '../src/workspaces.ts';

test('a declared read-only stable source pins a Git baseline and rejects ambiguous snapshots safely', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pararepo-stable-source-')));
  const root = join(dir, 'project');
  const gitSource = join(root, 'resources');
  const snapshots = join(root, 'repo', 'snapshots');
  const entry = join(root, 'repo', 'current');
  mkdirSync(snapshots, { recursive: true });
  mkdirSync(join(root, 'control'));
  git(root, ['init', '-b', 'main', gitSource]);
  const commit = (label: string) => {
    git(gitSource, ['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgSign=false',
      'commit','--allow-empty','-m',label]);
    return git(gitSource, ['rev-parse', 'HEAD']);
  };
  const historical = commit('First');
  const recorded = commit('Stable source');
  writeFileSync(join(root, 'CANONICAL.json'), JSON.stringify({ schema_version: 2, canonical_entry: 'resources',
    canonical_target_relative: 'resources', git_common_dir_relative: 'resources/.git', identity: { branch_observed: 'main' },
    stable_source_entry_relative: 'repo/current', workflow_registry_relative: 'control/WORKSPACE.json' }));
  const registry = { schema_version: 1, workspace_root: root, git_common_dir: join(gitSource, '.git'), resources_root: gitSource,
    resources_branch: 'main', stable_entry: entry, snapshots_root: snapshots };
  const registryPath = join(root, 'control', 'WORKSPACE.json');
  writeFileSync(registryPath, JSON.stringify(registry));
  function writeSnapshot(base: string) {
    const source = join(snapshots, base, 'source');
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, 'README.md'), 'Snapshot ' + base);
    const sourceId = createHash('sha256').update(base).digest('hex');
    const manifestText = JSON.stringify({ schema_version: 1, git: { commit: base, dirty: false }, source_id: sourceId });
    const manifestPath = join(dirname(source), 'SOURCE_MANIFEST.json');
    writeFileSync(manifestPath, manifestText);
    writeFileSync(join(dirname(source), 'STABLE.json'), JSON.stringify({
      schema_version: 1, commit: base, source_root: source, source_id: sourceId,
      source_manifest_sha256: createHash('sha256').update(manifestText).digest('hex'),
    }));
    return { source, manifestPath, manifestText };
  }
  const current = writeSnapshot(recorded);
  const old = writeSnapshot(historical);
  const emptyHistorical = join(snapshots, 'empty-historical');
  mkdirSync(emptyHistorical);
  chmodSync(current.source, 0o555);
  symlinkSync(current.source, entry, 'dir');
  const externalAlias = join(dir, 'alias');
  symlinkSync(current.source, externalAlias, 'dir');
  const rt = new LocalRuntime(join(dir, 'state'));
  t.after(() => { rt.close(); chmodSync(current.source, 0o755); rmSync(dir, { recursive: true, force: true }); });

  for (const path of [entry, externalAlias, current.source, dirname(current.source), join(entry, 'README.md')]) {
    const selection = selectRepositorySource(path);
    assert.equal(selection.repo?.root, gitSource);
    assert.equal(selection.snapshotBase, recorded);
  }
  assert.equal(inspectRepoFolder(entry).folder, current.source);
  assert.deepEqual(rt.baselineChoices(entry).map(choice => choice.targetRef), ['refs/heads/main']);
  const args = { id: 'stable-task', title: 'Work from stable source', repoPaths: [gitSource, entry, current.source] };
  const begun = await rt.begin(args);
  assert.equal(begun.workspaces.length, 1);
  assert.equal(begun.workspaces[0].base, recorded);
  assert.equal(git(begun.workspaces[0].path, ['rev-parse', 'HEAD']), recorded);
  assert.equal(existsSync(join(current.source, '.git')), false);
  assert.equal((await rt.begin(args)).workspaces[0].path, begun.workspaces[0].path);
  const catalog = localProjectControls(rt, async () => new Set(), { folder: async () => entry, files: async () => [] });
  const draft = await catalog('choose-folder', {}) as { token: string; folder: string };
  assert.equal(draft.folder, current.source);

  const reject = (path: string, message: RegExp) => assert.rejects(
    rt.begin({ id: 'should-not-register', title: 'Unverified source', repoPaths: [path] }), message);
  await reject(old.source, /not the current stable source/);
  await reject(emptyHistorical, /not the current stable source/);
  assert.equal(existsSync(join(emptyHistorical, '.git')), false);
  await assert.rejects(rt.attach(entry, 'refs/heads/other'), /declared branch/);
  writeFileSync(current.manifestPath, current.manifestText + '\n');
  await reject(entry, /metadata or source manifest could not be verified/);
  writeFileSync(current.manifestPath, current.manifestText);
  writeFileSync(registryPath, JSON.stringify({ ...registry, resources_branch: 'other' }));
  await reject(current.source, /registered snapshot directory/);
  writeFileSync(registryPath, JSON.stringify(registry));
  const projectManifest = join(root, 'CANONICAL.json');
  const saved = readFileSync(projectManifest, 'utf8');
  writeFileSync(projectManifest, JSON.stringify({ ...JSON.parse(saved), canonical_target_relative: 'missing-checkout' }));
  await reject(current.source, /canonical Git source is unavailable/);
  writeFileSync(projectManifest, saved);
  rmSync(entry);
  symlinkSync(join(snapshots, 'missing', 'source'), entry, 'dir');
  await reject(entry, /stable source entry or selected snapshot is unavailable/);
  rmSync(entry);
  symlinkSync(dir, entry, 'dir');
  await reject(entry, /registered snapshot directory/);
  assert.equal(selectRepositorySource(root).repo?.root, gitSource);
  rmSync(entry);
  symlinkSync(current.source, entry, 'dir');

  const next = commit('Git branch moved ahead of stable source');
  await reject(entry, /differs from the declared Git branch tip/);
  assert.equal(authorityState(gitSource)?.base, recorded);
  assert.equal(rt.store.getRepo(begun.workspaces[0].repoId).trustedHead, recorded);
  const nextSnapshot = writeSnapshot(next);
  rmSync(entry);
  symlinkSync(nextSnapshot.source, entry, 'dir');
  await assert.rejects(catalog('confirm-repo', { token: draft.token }), { code: 'needs_baseline' });
  await assert.rejects(rt.attach(entry), /awaiting independent Git baseline verification/);
  await assert.rejects(rt.begin({ ...args, repoPaths: [entry] }), /existing task already has a different fixed baseline/);
  assert.deepEqual(rt.bindings(args.id), begun.workspaces);
  assert.equal(rt.overview().matrices.length, 1);
});
