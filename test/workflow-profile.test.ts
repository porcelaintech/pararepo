import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { makeApplication } from '../src/app.ts';
import { git, readRef } from '../src/git.ts';
import { LocalRuntime } from '../src/local.ts';
import { approveProfile, loadApprovedProfile } from '../src/profile.ts';
import { readReceipt } from '../src/evidence.ts';
import { approveExternalReviewProfile, finishTask, operationGate, receiveNext, reviewExternal, submitTask } from '../src/workflow.ts';

test('a failed requirement check can be repaired on the same committed task and delivered', async (t) => {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'pararepo-workflow-static-')));
  const repo = join(tmp, 'website');
  await mkdir(repo);
  const rt = new LocalRuntime(join(tmp, 'state'));
  t.after(async () => {
    rt.close();
    await rm(tmp, { recursive: true, force: true });
  });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Pararepo fixture']);
  git(repo, ['config', 'user.email', 'fixture@example.invalid']);
  await writeFile(join(repo, 'index.html'), '<!doctype html><html><body><button>Old</button></body></html>');
  git(repo, ['add', 'index.html']);
  git(repo, ['commit', '-qm', 'Original static page']);
  const base = readRef(repo, 'HEAD');
  const {
    matrix,
    workspaces: [binding],
  } = await rt.begin({
    id: 'new-action',
    title: 'Change the existing action label',
    goal: 'The primary button displays Save changes.',
    repoPaths: [repo],
    sessionId: 'local-cli',
  });
  assert.equal((await loadApprovedProfile(rt.home, binding.profile)).id, 'auto-static-web-v1');
  await writeFile(
    join(binding.path, 'index.html'),
    '<!doctype html><html><body><button>Save changes</button></body></html>',
  );
  const input = { matrixId: matrix.id, repoId: binding.repoId };
  await assert.rejects(submitTask(rt, input), /pararepo_add_check/);
  const saved = readRef(binding.path, 'HEAD');
  assert.notEqual(saved, base);
  assert.equal(readRef(repo, 'HEAD'), base);
  assert.equal(rt.store.getOverview().queue.length, 0);
  const app = makeApplication(rt);
  const check = {
    id: 'button-label',
    label: 'Button displays the requested action',
    stages: ['fork', 'integration'],
    program:
      "import './node_modules/local-proof.mjs';",
    output: { type: 'file', path: 'action.txt', label: 'Checked action' },
  };
  await app.handler(
    'pararepo_add_check',
    { ...input, checks: [check] },
    { transport: 'local', access: 'write' },
  );
  const previousProfile = rt.binding(matrix.id, binding.repoId).profile;
  assert.notEqual(previousProfile, binding.profile);
  let failureEvidenceId = '';
  await assert.rejects(submitTask(rt, input), (error: Error) => {
    failureEvidenceId = /\[([a-f0-9]{64})\]/.exec(error.message)?.[1] ?? '';
    return Boolean(failureEvidenceId);
  });
  const oldReceipt = await readReceipt(rt.home, failureEvidenceId);
  assert.equal(oldReceipt.status, 'failed');
  assert.equal(oldReceipt.profileDigest, previousProfile);
  assert.equal(rt.store.getMatrix(matrix.id).stage, 'blocked');
  assert.equal(rt.store.getOverview().queue.length, 0);
  const repair = {
    ...input, revision: matrix.revision, expectedProfileDigest: previousProfile,
    checkId: 'req.button-label', reason: 'Use the file available in the isolated source',
    program: `
      import { readFileSync, writeFileSync } from 'node:fs';
      const page = readFileSync('index.html', 'utf8');
      if (!page.includes('<button>Save changes</button>')) process.exit(15);
      writeFileSync(process.env.PARAREPO_OUTPUT_DIR + '/action.txt', 'Save changes');
    `,
  };
  const repairCheck = (args: object) => app.handler(
    'pararepo_repair_check', args as Record<string, unknown>, { transport: 'local', access: 'write' },
  ) as Promise<{ id: string; profileDigest: string; trialEvidenceId: string }>;
  await assert.rejects(repairCheck({ ...repair, revision: matrix.revision + 1 }), /revision or verification profile changed/);
  await assert.rejects(repairCheck({ ...repair, checkId: 'static-entry' }), /Matrix-specific/);
  const gate = operationGate(rt, 'submit:' + binding.repoId + ':' + matrix.id);
  try {
    await assert.rejects(repairCheck(repair), /Another active operation/);
  } finally {
    gate.close();
  }
  await assert.rejects(repairCheck({ ...repair, program: 'process.exit(42)' }), /did not exit successfully/);
  assert.equal(rt.binding(matrix.id, binding.repoId).profile, previousProfile);
  const change = await repairCheck(repair);
  const pinned = rt.binding(matrix.id, binding.repoId).profile;
  assert.equal(change.profileDigest, pinned);
  assert.notEqual(pinned, previousProfile);
  assert.equal(readRef(binding.path, 'HEAD'), saved);
  assert.equal(rt.store.getMatrix(matrix.id).revision, matrix.revision);
  assert.equal(rt.store.getMatrix(matrix.id).stage, 'blocked');
  assert.deepEqual(rt.readJournal('requirement-check-repair:' + change.id), change);
  assert.deepEqual(await readReceipt(rt.home, failureEvidenceId), oldReceipt);
  assert.equal((await readReceipt(rt.home, change.trialEvidenceId)).status, 'passed');
  await assert.rejects(repairCheck(repair), /revision or verification profile changed/);
  const oldConfig = await loadApprovedProfile(rt.home, previousProfile);
  const newConfig = await loadApprovedProfile(rt.home, pinned);
  assert.deepEqual(newConfig.checks[0], oldConfig.checks[0]);
  assert.deepEqual(newConfig.checks[1].stages, oldConfig.checks[1].stages);
  assert.deepEqual(newConfig.checks[1].output, oldConfig.checks[1].output);
  const other = await approveProfile(rt.home, {
    id: 'later-root',
    checks: [
      {
        id: 'later',
        label: 'Deliberately fails if current repo policy leaks into bound Matrix',
        stages: ['fork', 'integration'],
        argv: [process.execPath, '-e', 'process.exit(49)'],
      },
    ],
  });
  rt.db.prepare('UPDATE roots SET profile=? WHERE id=?').run(other, binding.repoId);
  const submitted = await submitTask(rt, input);
  assert.equal(submitted.profile, pinned);
  assert.equal(submitted.candidate, saved);
  await assert.rejects(repairCheck({ ...repair, expectedProfileDigest: pinned }), /outstanding requests/);
  await assert.rejects(
    app.handler(
      'pararepo_add_check',
      { ...input, checks: [{ ...check, id: 'additional' }] },
      { transport: 'local', access: 'write' },
    ),
  );
  const accepted = await receiveNext(rt, { repoId: binding.repoId, key: 'actual-static-result' });
  assert.equal(accepted.state, 'accepted');
  const result = await finishTask(rt, { matrixId: matrix.id });
  assert.equal(result.matrix.stage, 'delivered');
  const page = result.delivery.outputs.find((o) => o.kind === 'html');
  assert.ok(page);
  assert.match(await readFile(page.reference, 'utf8'), /<button>Save changes<\/button>/);
  const receipt = await readReceipt(rt.home, result.delivery.evidenceId);
  assert.equal(receipt.profileDigest, pinned);
  assert.ok(receipt.checks.some((c) => c.id === 'req.button-label' && c.exitCode === 0));
  assert.doesNotMatch(git(repo, ['ls-tree', '-r', '--name-only', 'HEAD']), /pararepo.*mjs/);
});

test('a file-presence-only external review retains the trusted base until a check of that exact external commit succeeds', async (t) => {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'pararepo-external-specific-')));
  const repo = join(tmp, 'dataset');
  await mkdir(repo);
  const rt = new LocalRuntime(join(tmp, 'state'));
  t.after(async () => {
    rt.close();
    await rm(tmp, { recursive: true, force: true });
  });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Fixture']);
  git(repo, ['config', 'user.email', 'fixture@example.invalid']);
  await writeFile(join(repo, 'data.json'), '{"unit":"ms"}');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-qm', 'original']);
  const registered = await rt.attach(repo),
    original = registered.trustedHead;
  await writeFile(join(repo, 'data.json'), '{"unit":"seconds"}');
  git(repo, ['commit', '-qam', 'direct change']);
  const observed = readRef(repo, 'HEAD')!;
  await assert.rejects(reviewExternal(rt, { repoId: registered.id }), /pararepo_external/);
  assert.equal(rt.store.getRepo(registered.id).trustedHead, original);
  assert.equal(rt.store.getRepo(registered.id).observedHead, observed);
  const checks = [
    {
      id: 'new-unit',
      label: 'Verify the changed unit on the external source',
      stages: ['integration' as const],
      program:
        "import {readFileSync} from 'node:fs'; if(JSON.parse(readFileSync('data.json','utf8')).unit!=='seconds')process.exit(54)",
    },
  ];
  await assert.rejects(
    reviewExternal(rt, { repoId: registered.id, observed: original!, checks }),
    /current observed/,
  );
  const result = await reviewExternal(rt, { repoId: registered.id, observed, checks });
  assert.equal(result.state, 'verified');
  assert.equal(rt.store.getRepo(registered.id).trustedHead, observed);
  const receipt = await readReceipt(rt.home, result.evidenceId!);
  assert.ok(receipt.checks.some((c) => c.id === 'req.new-unit' && c.exitCode === 0));
});

test('an owner can update the policy for one external transition without changing queued checks', async (t) => {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'pararepo-external-recovery-')));
  const repo = join(tmp, 'project');
  await mkdir(repo);
  const rt = new LocalRuntime(join(tmp, 'state'));
  t.after(async () => {
    rt.close();
    await rm(tmp, { recursive: true, force: true });
  });
  git(repo, ['init', '-qb', 'main']);
  git(repo, ['config', 'user.name', 'Fixture']);
  git(repo, ['config', 'user.email', 'fixture@example.invalid']);
  await writeFile(join(repo, 'README.md'), 'Project');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-qm', 'Original']);
  const { matrix, workspaces: [binding] } = await rt.begin({
    id: 'existing-task', title: 'Existing task', goal: 'Keep the task bound',
    repoPaths: [repo], sessionId: 'local-cli',
  });
  const input = { matrixId: matrix.id, repoId: binding.repoId };
  const program = "import {writeFileSync} from 'node:fs'; writeFileSync(process.env.PARAREPO_OUTPUT_DIR+'/proof.txt','Verified');";
  const check = {
    id: 'outcome', label: 'Task check', stages: ['fork', 'integration'],
    program, output: { type: 'file', path: 'proof.txt', label: 'Proof' },
  };
  const app = makeApplication(rt);
  await app.handler('pararepo_add_check', { ...input, checks: [check] }, { transport: 'local', access: 'write' });
  const taskProfile = rt.binding(matrix.id, binding.repoId).profile;
  await writeFile(join(binding.path, 'task.txt'), 'Fixed candidate');
  await writeFile(join(repo, 'README.md'), 'External project update');
  git(repo, ['commit', '-qam', 'Verified by project']);
  const observed = readRef(repo, 'HEAD')!;
  const gate = operationGate(rt, 'receive:' + binding.repoId);
  try {
    await assert.rejects(submitTask(rt, input), /Another operation is reconciling/);
  } finally {
    gate.close();
  }
  assert.equal(rt.store.getMatrix(matrix.id).lastFailure, null);
  const candidate = readRef(binding.path, 'HEAD');
  let failedId = '';
  await assert.rejects(reviewExternal(rt, {
    repoId: binding.repoId, observed,
    checks: [{ ...check, stages: ['integration'], program: 'process.exit(42)' }],
  }), (error: Error) => {
    failedId = /\[([a-f0-9]{64})\]/.exec(error.message)?.[1] ?? '';
    return Boolean(failedId);
  });
  const previous = await readReceipt(rt.home, failedId);
  const approved = await approveExternalReviewProfile(rt, {
    repoId: binding.repoId, observed, reason: 'Project-specific review',
    profile: {
      id: 'external-review',
      checks: [{
        id: 'published-change', label: 'Check the external source', stages: ['integration'],
        output: { type: 'file', path: 'proof.txt', label: 'External proof' },
        argv: [process.execPath, '--input-type=module', '-e',
          "import { readFileSync } from 'node:fs'; if (readFileSync('README.md','utf8') !== 'External project update') process.exit(29); " + program],
      }],
    },
  });
  assert.equal(approved.previousProfile, previous.profileDigest);
  const verified = await reviewExternal(rt, { repoId: binding.repoId, observed });
  assert.equal(verified.head, observed);
  assert.equal((await readReceipt(rt.home, verified.evidenceId!)).profileDigest, approved.profile);
  assert.deepEqual(await readReceipt(rt.home, failedId), previous);
  const request = await submitTask(rt, input);
  assert.equal(request.candidate, candidate);
  assert.equal(request.base, observed);
  assert.equal(request.profile, taskProfile);
  const received = await receiveNext(rt, { repoId: binding.repoId, key: 'resume-existing' });
  assert.equal(received.state, 'accepted');
  assert.equal((await finishTask(rt, { matrixId: matrix.id })).matrix.stage, 'delivered');
});
