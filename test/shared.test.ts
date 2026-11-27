import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  discoverSharedBinding,
  fetchCandidate,
  joinShared,
  observeShared,
  publishShared,
  registerShared,
  reviewExternal,
  uploadCandidate,
  type SharedBinding,
} from '../src/shared.ts';

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Pararepo test',
      '-c',
      'user.email=fixture@invalid',
      '-c',
      'core.hooksPath=/dev/null',
      ...args,
    ],
    {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  ).trim();
}

function fixture(t: TestContext, empty = false) {
  const root = mkdtempSync(join(tmpdir(), 'pararepo-shared-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hub = join(root, 'shared.git');
  const writer = join(root, 'writer');
  const receiver = join(root, 'receiver');
  mkdirSync(hub);
  git(hub, 'init', '--bare', '-b', 'main');
  git(root, 'clone', hub, writer);
  let base: string | null = null;
  if (!empty) {
    writeFileSync(join(writer, 'seed.txt'), 'initial source');
    git(writer, 'add', 'seed.txt');
    git(writer, 'commit', '-m', 'Initial');
    base = git(writer, 'rev-parse', 'HEAD');
    git(writer, 'push', 'origin', 'HEAD:refs/heads/main');
  }
  git(root, 'clone', hub, receiver);
  const binding: SharedBinding = {
    repoId: 'demo-repo',
    authorityId: 'designated-receiver',
    remote: 'origin',
    targetRef: 'refs/heads/main',
  };
  return { root, hub, writer, receiver, base, binding };
}

function commit(cwd: string, name: string) {
  writeFileSync(join(cwd, name + '.txt'), name + '\n');
  git(cwd, 'add', name + '.txt');
  git(cwd, 'commit', '-m', name);
  return git(cwd, 'rev-parse', 'HEAD');
}

test('independent clones join one authority, exchange fixed source and accept exactly once', (t) => {
  const { writer, receiver, base, binding } = fixture(t);
  assert.equal(registerShared(receiver, binding).head, base);
  assert.equal(registerShared(receiver, binding).head, base);
  assert.equal(joinShared(writer, binding).head, base);
  const head = commit(writer, 'new-feature');
  const upload = uploadCandidate(writer, binding, { commit: head });
  assert.deepEqual(uploadCandidate(writer, binding, { commit: head }), upload);
  assert.equal(observeShared(writer, binding).head, base);
  const fixed = fetchCandidate(receiver, binding, { commit: head });
  assert.equal(git(receiver, 'show', fixed.ref + ':new-feature.txt'), 'new-feature');
  const request = { expectedBase: base, candidate: head, receiptId: 'record-a' };
  const accepted = publishShared(receiver, binding, request);
  assert.equal(accepted.head, head);
  assert.equal(accepted.observedHead, head);
  assert.equal(accepted.recovered, false);
  assert.equal(publishShared(receiver, binding, request).recovered, true);
  assert.equal(observeShared(writer, binding).head, head);
  const later = commit(writer, 'external');
  git(writer, 'push', 'origin', 'HEAD:refs/heads/main');
  const historical = publishShared(receiver, binding, request);
  assert.equal(historical.head, head);
  assert.equal(historical.observedHead, later);
  const review = reviewExternal(receiver, binding, { observed: later });
  assert.equal(review.commit, later);
  assert.throws(() => publishShared(receiver, binding, { ...request, candidate: later }), {
    code: 'receipt_conflict',
  });
});

test('external advancement is preserved when a stale candidate is submitted', (t) => {
  const { writer, receiver, base, binding } = fixture(t);
  registerShared(receiver, binding);
  git(writer, 'checkout', '-b', 'independent');
  const candidate = commit(writer, 'candidate');
  uploadCandidate(writer, binding, { commit: candidate });
  fetchCandidate(receiver, binding, { commit: candidate });
  git(writer, 'checkout', 'main');
  const external = commit(writer, 'external');
  git(writer, 'push', 'origin', 'HEAD:refs/heads/main');
  assert.throws(() => publishShared(receiver, binding, { expectedBase: base, candidate, receiptId: 'record-b' }), {
    code: 'baseline_changed',
  });
  assert.equal(observeShared(receiver, binding).head, external);
  assert.throws(() => reviewExternal(receiver, binding, { observed: base! }), { code: 'source_changed' });
  reviewExternal(receiver, binding, { observed: external });
  assert.throws(
    () => publishShared(receiver, binding, { expectedBase: external, candidate, receiptId: 'record-c' }),
    { code: 'non_fast_forward' },
  );
});

test('matching Git content is insufficient to join a different repo or authority', (t) => {
  const { writer, receiver, binding } = fixture(t);
  assert.equal(discoverSharedBinding(writer, binding), null);
  registerShared(receiver, binding);
  assert.deepEqual(discoverSharedBinding(writer, binding), binding);
  assert.throws(() => discoverSharedBinding(writer, { ...binding, authorityId: 'another-receiver' }), {
    code: 'shared_identity_mismatch',
  });
  assert.throws(() => joinShared(writer, { ...binding, repoId: 'other-repo' }), {
    code: 'shared_identity_mismatch',
  });
  assert.throws(() => registerShared(writer, { ...binding, authorityId: 'second-receiver' }), {
    code: 'shared_ref_conflict',
  });
  assert.throws(() => joinShared(writer, { ...binding, targetRef: 'refs/heads/release' }), {
    code: 'shared_identity_mismatch',
  });
});

test('new repo can transfer its initial product before fixing a first baseline', (t) => {
  const { writer, receiver, binding } = fixture(t, true);
  assert.equal(registerShared(receiver, binding).head, null);
  const first = commit(writer, 'first');
  uploadCandidate(writer, binding, { commit: first });
  fetchCandidate(receiver, binding, { commit: first });
  assert.equal(
    publishShared(receiver, binding, { expectedBase: null, candidate: first, receiptId: 'first' }).head,
    first,
  );
  assert.equal(observeShared(writer, binding).head, first);
});

test('loss of connectivity never turns into a new baseline and recovers on reconnect', (t) => {
  const { writer, receiver, hub, base, binding } = fixture(t);
  registerShared(receiver, binding);
  renameSync(hub, hub + '-offline');
  const edit = commit(writer, 'offline-work');
  assert.throws(() => observeShared(receiver, binding), { code: 'shared_unreachable' });
  assert.throws(() => uploadCandidate(writer, binding, { commit: edit }), { code: 'shared_unreachable' });
  renameSync(hub + '-offline', hub);
  assert.equal(observeShared(receiver, binding).head, base);
  assert.equal(uploadCandidate(writer, binding, { commit: edit }).commit, edit);
});

test('a protected remote rejects both the target update and its proof atomically', (t) => {
  const { writer, receiver, hub, base, binding } = fixture(t);
  registerShared(receiver, binding);
  const candidate = commit(writer, 'receiver-policy');
  uploadCandidate(writer, binding, { commit: candidate });
  fetchCandidate(receiver, binding, { commit: candidate });
  const hook = join(hub, 'hooks', 'update');
  writeFileSync(hook, '#!/bin/sh\n[ "$1" != "refs/heads/main" ]\n', { mode: 0o755 });
  git(hub, 'config', 'core.hooksPath', join(hub, 'hooks'));
  const request = { expectedBase: base, candidate, receiptId: 'denied-by-branch-policy' };
  assert.throws(() => publishShared(receiver, binding, request), { code: 'shared_write_rejected' });
  assert.equal(observeShared(receiver, binding).head, base);
  assert.equal(git(hub, 'for-each-ref', '--format=%(refname)', 'refs/pararepo/shared-v1/receipts/'), '');
});
