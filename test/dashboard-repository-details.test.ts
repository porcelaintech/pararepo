import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DashboardRepositoryDetails } from '../src/dashboard-repository-details.ts';
import { git } from '../src/git.ts';
import { LocalRuntime } from '../src/local.ts';

async function waitUntil(observed: () => boolean) {
  const signal = AbortSignal.timeout(15_000);
  while (!observed()) await delay(25, undefined, { signal });
}

test('a delayed Git result stays with its trusted commit and idle repositories reuse verified metadata', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pararepo-details-')));
  const repo = join(dir, 'repo');
  const rt = new LocalRuntime(join(dir, 'state'));
  const previousPath = process.env.PATH!;
  let cache: DashboardRepositoryDetails | undefined;
  try {
    mkdirSync(repo);
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Fixture']);
    git(repo, ['config', 'user.email', 'fixture@example.invalid']);
    git(repo, ['commit', '--allow-empty', '-m', 'Baseline']);
    const { matrix, workspaces: [binding] } = await rt.begin({
      id: 'candidate', title: 'Candidate', repoPaths: [repo], sessionId: 'codex:metadata-test',
    });
    const { repoId, base } = binding;
    assert.ok(base);
    execFileSync('git', ['commit', '--allow-empty', '-m', 'Candidate'], {
      cwd: binding.path, env: { ...process.env, GIT_COMMITTER_DATE: '2004-01-02T00:00:00Z' },
    });
    const head = git(binding.path, ['rev-parse', 'HEAD']);
    const date = git(binding.path, ['show', '-s', '--format=%cI', head]);
    assert.notEqual(date, git(repo, ['show', '-s', '--format=%cI', base]));
    git(repo, ['merge', '--ff-only', head]);

    const callsFile = join(dir, 'calls');
    const calls = () => readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean);
    writeFileSync(callsFile, '');
    for (const commit of [base, head]) writeFileSync(join(dir, 'hold-' + commit), '');
    writeFileSync(join(dir, 'git'), [
      '#!/bin/sh',
      'dir=${0%/*}',
      'echo "$*" >> "$dir/calls"',
      'for arg do',
      '  tries=0',
      '  while [ -f "$dir/hold-$arg" ]; do',
      '    tries=$((tries+1))',
      '    [ "$tries" -lt 160 ] || exit 1',
      '    sleep 0.05',
      '  done',
      'done',
      'PATH="${PATH#*:}" exec git "$@"', '',
    ].join('\n'), { mode: 0o755 });
    process.env.PATH = dir + delimiter + previousPath;
    cache = new DashboardRepositoryDetails(rt);
    const details = cache;
    const initialVersion = details.version;
    assert.equal(details.get(repoId, base).trustedHeadCommittedAt, undefined);
    await waitUntil(() => calls().some(call => call.includes(base)));

    rt.store.observeHead({ repoId, head, expectedObserved: base });
    rt.store.trustObserved({ repoId, head, expectedTrusted: base, evidence: 'fixture-proof' });
    const current = () => details.get(repoId, head);
    assert.equal(current().trustedHeadCommittedAt, undefined);
    rmSync(join(dir, 'hold-' + base));
    await waitUntil(() => {
      assert.equal(current().trustedHeadCommittedAt, undefined);
      return calls().some(call => call.includes(head));
    });
    rmSync(join(dir, 'hold-' + head));
    await waitUntil(() => current().trustedHeadCommittedAt === date);
    assert.ok(details.version > initialVersion);
    assert.equal(calls().filter(line => line.includes(' show ') && line.includes(head)).length, 1);
    assert.ok(!calls().some(line => line.includes('for-each-ref')));
    const before = calls();
    for (let i = 0; i < 10; i++) assert.equal(current().trustedHeadCommittedAt, date);
    await delay(150);
    assert.deepEqual(calls(), before);

    const submission = 'submitted-source:' + matrix.digest + ':' + repoId;
    rt.writeJournal(submission, head);
    assert.equal(current().trustedHeadCommittedAt, date);
    await waitUntil(() => current().pendingReceipts?.includes(matrix.id) === true);
    rt.writeJournal(submission, base);
    assert.equal(current().trustedHeadCommittedAt, date);
    assert.ok(!current().pendingReceipts?.includes(matrix.id));
    assert.equal(calls().filter(line => line.includes(' show ') && line.includes(head)).length, 1);
  } finally {
    // Release any waiting Git child before closing its worker on assertion failure.
    for (const name of readdirSync(dir))
      if (name.startsWith('hold-')) rmSync(join(dir, name));
    await cache?.close();
    process.env.PATH = previousPath;
    rt.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
