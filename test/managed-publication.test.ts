import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { git } from '../src/git.ts';
import { canonical, digestBytes } from '../src/profile.ts';
import type { VerificationReceipt } from '../src/evidence.ts';
import { withSnapshotPublication } from '../src/snapshot-publication.ts';
import { detectProjectProfile } from '../src/project-profile.ts';
import {
  acceptIntegration,
  authorityState,
  createTaskWorkspace,
  initializeAuthority,
  prepareIntegration,
} from '../src/workspaces.ts';

test('managed publication verifies the inventory and moves the real project snapshot with the Git receipt', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pararepo-managed-test-')));
  const work = await realpath(await mkdtemp(join(tmpdir(), 'pararepo-managed-checkouts-')));
  const repo = join(root, 'resources'),
    control = join(root, 'control'),
    snapshots = join(root, 'snapshots'),
    entry = join(root, 'stable');
  await mkdir(repo);
  await mkdir(join(control, 'locks'), { recursive: true });
  await mkdir(snapshots);
  const save = (path: string, value: unknown) => writeFile(path, JSON.stringify(value));
  const commit = (cwd: string) => {
    git(cwd, ['add', 'README.md']);
    git(cwd, [
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@localhost',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'source',
    ]);
    return git(cwd, ['rev-parse', 'HEAD']);
  };
  git(repo, ['init', '-qb', 'main']);
  await writeFile(join(repo, 'README.md'), 'old');
  const base = commit(repo),
    targetRef = 'refs/heads/main';
  await save(join(root, 'CANONICAL.json'), {
    schema_version: 2,
    canonical_entry: 'resources',
    canonical_target_relative: 'resources',
    git_common_dir_relative: 'resources/.git',
    identity: { branch_observed: 'main' },
    stable_source_entry_relative: 'stable',
    workflow_registry_relative: 'control/registry.json',
  });
  await save(join(control, 'registry.json'), {
    schema_version: 1,
    registry_id: 'demo',
    workspace_root: root,
    git_common_dir: join(repo, '.git'),
    resources_root: repo,
    resources_branch: 'main',
    stable_entry: entry,
    snapshots_root: snapshots,
    governance_root: control,
  });
  const old = join(snapshots, base, 'source'),
    sourceId = digestBytes('old');
  await mkdir(old, { recursive: true });
  await writeFile(join(old, 'README.md'), 'old');
  const manifest = {
    schema_version: 1,
    kind: 'source-manifest',
    source_id: sourceId,
    git: { commit: base, dirty: false },
  };
  await save(join(dirname(old), 'SOURCE_MANIFEST.json'), manifest);
  await save(join(dirname(old), 'STABLE.json'), {
    schema_version: 1,
    kind: 'stable-source',
    commit: base,
    source_root: old,
    source_id: sourceId,
    source_manifest_sha256: digestBytes(JSON.stringify(manifest)),
  });
  await symlink(old, entry);
  initializeAuthority(repo, { targetRef, expectedBase: base });
  const task = createTaskWorkspace(repo, { matrixId: 'task', base, workspaceRoot: work });
  await writeFile(join(task.path, 'README.md'), 'new');
  const head = commit(task.path);
  prepareIntegration(repo, {
    base,
    members: [{ matrixId: 'task', commit: head, workspace: task.path }],
    workspaceRoot: work,
  });
  const output = join(work, 'inventory.json');
  const files = [{ path: 'README.md', bytes: 3, sha256: digestBytes('new') }];
  await save(output, { version: '1', files });
  const evidence = digestBytes('test-receipt');
  const proof = {
    id: evidence,
    context: { matrixRevision: 'revision' },
    checks: [
      {
        id: 'req.stable-source-inventory',
        status: 'passed',
        output: { path: output, sha256: digestBytes(await readFile(output)) },
      },
    ],
  } as VerificationReceipt;
  let checkpoint = true;
  const apply = () =>
    withSnapshotPublication(repo, targetRef, base, head, 'one', proof, (switchSnapshot) =>
      acceptIntegration(repo, {
        base,
        candidate: head,
        receiptId: 'one',
        evidence,
        switchSnapshot,
        onCheckpoint: (phase) => {
          if (checkpoint && phase === 'index_prepared') throw Error('Interrupted before switch');
        },
      }),
    );
  await assert.rejects(apply, /Interrupted/);
  assert.equal(await realpath(entry), old);
  assert.equal(authorityState(repo)?.base, base);
  checkpoint = false;
  const receipt = await apply();
  assert.equal(receipt.commit, head);
  assert.equal(receipt.snapshotRequired, true);
  assert.equal(await readFile(join(entry, 'README.md'), 'utf8'), 'new');
  assert.equal(authorityState(repo)?.base, head);
  const published = dirname(await realpath(entry));
  const current = JSON.parse(await readFile(join(published, 'STABLE.json'), 'utf8'));
  assert.equal(current.source_id, digestBytes(canonical(files)));
  assert.equal(current.acceptance.evidence_id, evidence);
  assert.equal((await apply()).receiptId, 'one');
  await chmod(published, 0o700);
  await chmod(join(published, 'source'), 0o700);
  await writeFile(join(published, 'source', 'extra.txt'), 'unverified');
  await assert.rejects(apply, /Unexpected snapshot content/);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(work, { recursive: true, force: true });
  });
});

test('a pnpm workspace binds pnpm checks and a conflicting lock requires a matching profile', async (t) => {
  const repo = await realpath(await mkdtemp(join(tmpdir(), 'pararepo-pnpm-profile-')));
  t.after(() => rm(repo, { recursive: true, force: true }));
  git(repo, ['init', '-qb', 'main']);
  const save = () => {
    git(repo, ['add', '.']);
    git(repo, [
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@localhost',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'baseline',
    ]);
    return git(repo, ['rev-parse', 'HEAD']);
  };
  await writeFile(join(repo, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  await writeFile(
    join(repo, 'package.json'),
    JSON.stringify({ packageManager: 'pnpm@10.33.2', scripts: { test: 'node test.js' } }),
  );
  const selected = await detectProjectProfile(repo, save());
  assert.equal(selected.kind, 'pnpm');
  assert.equal(selected.profile.checks[0].pnpmInput?.version, '10.33.2');
  await writeFile(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node test.js' } }));
  await writeFile(join(repo, 'package-lock.json'), '{}');
  const conflict = await detectProjectProfile(repo, save());
  assert.equal(conflict.profile.checks[0].id, 'package-manager-unresolved');
});
