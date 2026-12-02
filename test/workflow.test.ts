import assert from 'node:assert/strict';
import childProcess, { execFileSync, type SpawnOptions } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import { readReceipt } from '../src/evidence.ts';
import { LocalRuntime } from '../src/local.ts';
import { configureAutoReception, startAutoReception } from '../src/auto-reception.ts';
import { strengthenProjectProfile } from '../src/project-profile.ts';
import { finishTask, receiveNext, resolveTaskConflict, retireTask, reviewExternal, submitTask } from '../src/workflow.ts';

const git = (root: string, ...args: string[]) =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();

const forkCheck = `
import fs from 'node:fs';
const product=JSON.parse(fs.readFileSync('product.json','utf8'));
if (!product.field) { console.log('claimed-passed=true'); process.exit(19); }
`;
const integrationCheck = `
import fs from 'node:fs';
import path from 'node:path';
const base=process.env.PARAREPO_SOURCES_DIR;
const products=fs.readdirSync(base).map(id=>JSON.parse(fs.readFileSync(path.join(base,id,'product.json'),'utf8')));
if(products.some(p=>p.broken)) process.exit(8);
const web=products.find(p=>p.kind==='web'), api=products.find(p=>p.kind==='api');
if(web && api && web.field!==api.field){ console.log('Export parameter contract differs');process.exit(17); }
const value=products.map(p=>p.kind+':'+p.field).sort().join(', ');
fs.writeFileSync(path.join(process.env.PARAREPO_OUTPUT_DIR,'result.html'),'<p>'+value+'</p>');
`;

async function project(root: string, name: string) {
  const cwd = join(root, name);
  await mkdir(join(cwd, 'test'), { recursive: true });
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'config', 'user.name', 'Pararepo workflow fixture');
  git(cwd, 'config', 'user.email', 'workflow@example.invalid');
  git(cwd, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(cwd, 'product.json'), JSON.stringify({ kind: name, field: 'period' }));
  await writeFile(join(cwd, 'notes.txt'), 'original\n');
  for (const stage of ['fork', 'integration', 'artifact'])
    await writeFile(
      join(cwd, 'test', 'pararepo.' + stage + '.mjs'),
      stage === 'fork' ? forkCheck : integrationCheck,
    );
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'Established product');
  return cwd;
}
async function fixture(t: TestContext, names: string[] = ['web']) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pararepo-workflow-')));
  const rt = new LocalRuntime(join(root, 'state'));
  t.after(async () => {
    rt.close();
    await rm(root, { recursive: true, force: true });
  });
  const paths: Record<string, string> = {};
  for (const name of names) paths[name] = await project(root, name);
  const begin = (id: string, projects = names) =>
    rt.begin({
      id,
      title: '按月导出账单 ' + id,
      sessionId: id + '-session',
      repoPaths: projects.map((n) => paths[n]),
    });
  return { root, rt, paths, begin };
}
async function change(path: string, kind: string, field: string, more: object = {}) {
  await writeFile(join(path, 'product.json'), JSON.stringify({ kind, field, ...more }));
}
test('automatic reception batches compatible policies and delivers only each member’s own checks', async (t) => {
  const { rt, begin } = await fixture(t);
  const a = await begin('batch-a');
  const b = await begin('batch-b');
  const repoId = a.workspaces[0].repoId;
  for (const item of [a, b]) {
    const binding = item.workspaces[0];
    const id = item.matrix.id;
    await writeFile(join(binding.path, id + '.txt'), id);
    const profile = await strengthenProjectProfile(rt.home, binding.profile, [{
      id: 'member', label: id, stages: ['integration'],
      program: `import fs from 'node:fs'; fs.writeFileSync(process.env.PARAREPO_OUTPUT_DIR + '/member.txt', fs.readFileSync('${id}.txt'));`,
      output: { type: 'file', path: 'member.txt', label: id },
    }]);
    rt.db.prepare('UPDATE bindings SET profile=? WHERE matrixId=? AND repoId=?').run(profile, id, repoId);
    await submitTask(rt, { matrixId: id, repoId });
  }
  assert.equal(rt.store.receptionQueue(repoId).length, 2);
  configureAutoReception(rt, repoId, true);
  const stop = startAutoReception(rt, 20);
  try {
    const deadline = Date.now() + 10_000;
    while (rt.store.receptionQueue(repoId).length && Date.now() < deadline) await delay(20);
    assert.equal(rt.store.receptionQueue(repoId).length, 0);
    const first = await finishTask(rt, { matrixId: a.matrix.id });
    const second = await finishTask(rt, { matrixId: b.matrix.id });
    assert.equal(first.delivery.evidenceId, second.delivery.evidenceId);
    assert.equal(first.delivery.sources[repoId], second.delivery.sources[repoId]);
    for (const delivered of [first, second]) {
      const own = delivered.delivery.outputs.filter(output => output.kind === 'file');
      assert.deepEqual(own.map(output => output.label), [delivered.matrix.id]);
      assert.equal(await readFile(own[0].reference, 'utf8'), delivered.matrix.id);
    }
  } finally {
    await stop();
  }
});
test('local workflow preserves pre-existing dirty work, validates accepted files, seals repeatable delivery and safely retires the copy', async (t) => {
  const { rt, paths, begin } = await fixture(t);
  await writeFile(join(paths.web, 'notes.txt'), 'unfinished before installation\n');
  const {
    matrix,
    workspaces: [b],
  } = await begin('monthly');
  assert.equal(await readFile(join(b.path, 'notes.txt'), 'utf8'), 'original\n');
  await change(b.path, 'web', 'month');
  const input = {
    matrixId: matrix.id,
    repoId: b.repoId,
    paths: ['product.json'],
    message: 'Support the selected month',
  };
  const req = await submitTask(rt, input);
  assert.equal(req.repoId, b.repoId);
  assert.equal(req.state, 'queued');
  const accepted = await receiveNext(rt, { repoId: b.repoId, key: 'monthly-accept', owner: 'local' });
  assert.equal(accepted.state, 'accepted');
  assert.equal(rt.store.getMatrix(matrix.id).stage, 'accepted');
  assert.equal(git(paths.web, 'rev-parse', 'refs/heads/main'), accepted.commit);
  assert.equal(await readFile(join(paths.web, 'notes.txt'), 'utf8'), 'unfinished before installation\n');
  assert.equal(JSON.parse(await readFile(join(paths.web, 'product.json'), 'utf8')).field, 'month');
  const completed = await finishTask(rt, { matrixId: matrix.id });
  assert.equal(completed.matrix.stage, 'delivered');
  assert.match(completed.reply, /month|Application result|结果/i);
  assert.deepEqual(completed.originalCheckoutChanges, [{repoId:b.repoId, path:b.root, dirty:true,
    changes:[{status:' M', path:'notes.txt'}]}]);
  assert.equal(completed.delivery.sources[b.repoId], accepted.commit);
  const before = rt.store.events(0, 500).filter((e) => e.event === 'request.accepted').length;
  const repeated = await finishTask(rt, { matrixId: matrix.id });
  assert.equal(repeated.delivery.evidenceId, completed.delivery.evidenceId);
  assert.equal(rt.store.events(0, 500).filter((e) => e.event === 'request.accepted').length, before);
  await retireTask(rt, { matrixId: matrix.id });
  await assert.rejects(access(b.path));
  assert.equal(rt.store.getMatrix(matrix.id).delivery?.evidenceId, completed.delivery.evidenceId);
  const frozen = await readReceipt(rt.home, completed.delivery.evidenceId);
  assert.equal(frozen.status, 'passed');
  assert.equal(frozen.context.sourceIds[b.repoId], accepted.commit);
});
test('submission compares with the individual task start when another requirement advances main', async t => {
  const { rt, paths, begin } = await fixture(t);
  const empty = await begin('untouched'), feature = await begin('feature'), sibling = await begin('sibling');
  const [original] = empty.workspaces, [changed] = feature.workspaces, [other] = sibling.workspaces;
  const repoId = original.repoId;
  const submit = (matrixId: string) => submitTask(rt, { matrixId, repoId });
  const receive = (key: string) => receiveNext(rt, { repoId, key, owner: 'local' });
  await writeFile(join(paths.web, 'notes.txt'), 'misplaced edit in main');
  await change(changed.path, 'web', 'month');
  git(changed.path, 'commit', '-qam', 'Feature implementation');
  const candidate = git(changed.path, 'rev-parse', 'HEAD');
  git(other.path, 'merge', '--ff-only', candidate);
  await submit(sibling.matrix.id);
  assert.equal((await receive('advance')).commit, candidate);
  await assert.rejects(submit(empty.matrix.id), (error: Error & {code: string}) =>
    error.code === 'empty_submission' && error.message.includes(original.path) && error.message.includes(paths.web));
  assert.equal(rt.readJournal('submitted-source:' + empty.matrix.digest + ':' + repoId), null);
  assert.equal(rt.store.receptionQueue(repoId).length, 0);
  assert.equal(await readFile(join(paths.web, 'notes.txt'), 'utf8'), 'misplaced edit in main');
  assert.equal(await readFile(join(original.path, 'notes.txt'), 'utf8'), 'original\n');

  // Recover a legacy empty request without examining its verification input or advancing the target.
  const legacy = rt.store.enqueue({matrixId: empty.matrix.id, revision: 1, repoId, candidate: original.base!,
    base: candidate, profile: original.profile, evidenceId: 'legacy-empty', resources: []});
  await assert.rejects(receive('legacy'), {code: 'empty_submission'});
  assert.equal(rt.store.getRequest(legacy.id).state, 'withdrawn');
  assert.equal(rt.store.getRepo(repoId).trustedHead, candidate);

  // This task has a real changed commit, even though main now points at that exact commit.
  const fixed = await submit(feature.matrix.id);
  assert.equal(fixed.candidate, candidate);
  assert.equal((await receive('included')).commit, candidate);
  assert.equal((await finishTask(rt, {matrixId: feature.matrix.id})).matrix.stage, 'delivered');
});

test('pending edits and later commits in the accepted task must be reconciled before first delivery', async t => {
  const { rt, begin, paths } = await fixture(t);
  const { matrix, workspaces: [task] } = await begin('late-edits');
  const submit = () => submitTask(rt, { matrixId: matrix.id, repoId: task.repoId });
  const finish = () => finishTask(rt, { matrixId: matrix.id });
  await change(task.path, 'web', 'month');
  const request = await submit();
  await receiveNext(rt, { repoId: task.repoId, key: matrix.id, owner: 'local' });

  const late = join(task.path, 'late.txt');
  await writeFile(late, 'pending');
  await assert.rejects(submit(), { code: 'unsubmitted_changes' });
  await assert.rejects(finish(), { code: 'unsubmitted_changes' });
  assert.equal(rt.store.getMatrix(matrix.id).stage, 'accepted');
  assert.equal(await readFile(late, 'utf8'), 'pending');

  git(task.path, 'add', 'late.txt');
  git(task.path, 'commit', '-qm', 'Follow-up changes');
  await assert.rejects(finish(), { code: 'unsubmitted_changes' });
  await assert.rejects(submit(), { code: 'unsubmitted_changes' });
  git(task.path, 'branch', 'saved-follow-up', 'HEAD');
  git(task.path, 'reset', '--keep', request.candidate);
  assert.equal(git(paths.web, 'show', 'saved-follow-up:late.txt'), 'pending');
  assert.equal((await submit()).id, request.id);
  const sealed = await finish();

  await writeFile(late, 'after delivery');
  assert.equal((await finish()).delivery.evidenceId, sealed.delivery.evidenceId);
  await assert.rejects(submit(), { code: 'unsubmitted_changes' });
  await rm(late);
  await retireTask(rt, { matrixId: matrix.id });
  assert.equal((await finish()).delivery.evidenceId, sealed.delivery.evidenceId);
  assert.equal((await submit()).id, request.id);
});

test('first research delivery accounts for unsubmitted work in every bound repository', async t => {
  const { rt, paths } = await fixture(t, ['api', 'web']);
  const { matrix, workspaces: [report, other] } = await rt.begin({
    id: 'research-edits', title: 'Inspect the sources', target: 'research', repoPaths: [paths.api, paths.web],
  });
  await writeFile(join(report.path, 'report.md'), 'Fixed report');
  git(report.path, 'add', 'report.md');
  git(report.path, 'commit', '-qm', 'Research result');
  const finish = () => finishTask(rt, { matrixId: matrix.id, research: { repoId: report.repoId, path: 'report.md' } });

  await writeFile(join(report.path, 'notes.txt'), 'unstaged changes');
  await assert.rejects(finish(), { code: 'unsubmitted_changes' });
  git(report.path, 'commit', '-qam', 'Preserve research notes');
  await writeFile(join(other.path, 'notes.txt'), 'staged changes in sibling');
  git(other.path, 'add', 'notes.txt');
  await assert.rejects(finish(), { code: 'unsubmitted_changes' });
  assert.equal(rt.store.getMatrix(matrix.id).delivery, null);
  assert.equal(git(other.path, 'show', ':notes.txt'), 'staged changes in sibling');
  git(other.path, 'commit', '-qm', 'Preserve research notes');
  assert.equal((await finish()).matrix.stage, 'delivered');
});

test('two repositories receive separately and one delivery receipt verifies the exact pair', async (t) => {
  const { rt, begin } = await fixture(t, ['api', 'web']);
  const { matrix, workspaces } = await begin('two-repositories');
  for (const b of workspaces) {
    await change(b.path, basename(b.root), 'month');
    await submitTask(rt, { matrixId: matrix.id, repoId: b.repoId, paths: ['product.json'] });
  }
  const [a, b] = workspaces;
  await receiveNext(rt, { repoId: a.repoId, key: 'a', owner: 'first' });
  assert.equal(rt.store.getMatrix(matrix.id).stage, 'partial');
  await assert.rejects(finishTask(rt, { matrixId: matrix.id }));
  await receiveNext(rt, { repoId: b.repoId, key: 'b', owner: 'second' });
  const completed = await finishTask(rt, { matrixId: matrix.id });
  const receipt = await readReceipt(rt.home, completed.delivery.evidenceId);
  assert.deepEqual(Object.keys(receipt.context.sourceIds).sort(), workspaces.map((w) => w.repoId).sort());
  assert.deepEqual(receipt.context.sourceIds, completed.delivery.sources);
  assert.ok(receipt.checks.some((c) => c.output));
  assert.equal(completed.matrix.stage, 'delivered');
});
test('two green per-repository checks cannot replace a failed cross-repository contract', async (t) => {
  const { rt, begin } = await fixture(t, ['api', 'web']);
  const { matrix, workspaces } = await begin('broken-month');
  for (const b of workspaces) {
    const kind = basename(b.root);
    await change(b.path, kind, kind === 'api' ? 'billing_month' : 'month');
    await submitTask(rt, { matrixId: matrix.id, repoId: b.repoId, paths: ['product.json'] });
    await receiveNext(rt, { repoId: b.repoId, key: kind, owner: 'local' });
  }
  await assert.rejects(finishTask(rt, { matrixId: matrix.id }));
  const stored = rt.store.getMatrix(matrix.id);
  assert.equal(stored.delivery, null);
  assert.deepEqual(Object.keys(stored.acceptedSources).sort(), workspaces.map((w) => w.repoId).sort());
});
test('failing actual checks cannot publish a candidate even when its stdout claims success', async (t) => {
  const { rt, paths, begin } = await fixture(t);
  const head = git(paths.web, 'rev-parse', 'HEAD');
  const {
    matrix,
    workspaces: [b],
  } = await begin('failed-process');
  await change(b.path, 'web', '');
  await assert.rejects(submitTask(rt, { matrixId: matrix.id, repoId: b.repoId, paths: ['product.json'] }));
  assert.equal(rt.store.getOverview().queue.length, 0);
  assert.equal(rt.store.getMatrix(matrix.id).delivery, null);
  assert.equal(git(paths.web, 'rev-parse', 'HEAD'), head);
});
test('external updates are observed and verified before becoming new tasks’ source', async (t) => {
  const { rt, paths, begin } = await fixture(t);
  const repo = await rt.attach(paths.web),
    initial = repo.trustedHead;
  await writeFile(join(paths.web, 'externally-added.txt'), 'external contribution');
  git(paths.web, 'add', 'externally-added.txt');
  git(paths.web, 'commit', '-qm', 'Direct external edit');
  const external = git(paths.web, 'rev-parse', 'HEAD');
  await rt.attach(paths.web);
  assert.equal(rt.store.getRepo(repo.id).observedHead, external);
  assert.equal(rt.store.getRepo(repo.id).trustedHead, initial);
  await reviewExternal(rt, { repoId: repo.id });
  assert.equal(rt.store.getRepo(repo.id).trustedHead, external);
  const next = await begin('after-external');
  assert.equal(next.workspaces[0].base, external);
  assert.equal(
    await readFile(join(next.workspaces[0].path, 'externally-added.txt'), 'utf8'),
    'external contribution',
  );
});

test('a confirmed merge conflict preserves its request and lets independent work through before resuming in order', async (t) => {
  // The governed run already isolates the entire fixture, including its real
  // check processes. macOS and Linux do not allow starting a second sandbox there.
  if (process.env.PARAREPO_SOURCES_DIR && process.env.PARAREPO_OUTPUT_DIR) {
    const { spawn } = childProcess;
    const launcher = t.mock.method(childProcess, 'spawn', (file: string, args: string[], options: SpawnOptions) => {
      if (file === '/usr/bin/sandbox-exec') return spawn(args[2], args.slice(3), options);
      if (file === '/usr/bin/bwrap' || file === '/bin/bwrap') {
        const executable = args.indexOf('--') + 1;
        return spawn(args[executable], args.slice(executable + 1), options);
      }
      return spawn(file, args, options);
    });
    syncBuiltinESMExports();
    t.after(() => {
      launcher.mock.restore();
      syncBuiltinESMExports();
    });
  }
  const { rt, begin, paths } = await fixture(t);
  const a = await begin('conflict-a');
  const b = await begin('conflict-b');
  const c = await begin('independent-c');
  const repoId = a.workspaces[0].repoId;
  const [aFork, bFork, cFork] = [a, b, c].map(task => task.workspaces[0]);
  assert.equal(new Set([aFork.path, bFork.path, cFork.path]).size, 3);
  assert.equal(new Set([aFork.base, bFork.base, cFork.base]).size, 1);
  await change(aFork.path, 'web', 'month');
  await change(bFork.path, 'web', 'week');
  await writeFile(join(cFork.path, 'independent.txt'), 'C can land independently\n');
  const [submittedA, submittedB, submittedC] = [
    await submitTask(rt, { matrixId: a.matrix.id, repoId }),
    await submitTask(rt, { matrixId: b.matrix.id, repoId }),
    await submitTask(rt, { matrixId: c.matrix.id, repoId }),
  ];
  const receive = (runtime: LocalRuntime, key: string, batchLimit?: number) =>
    receiveNext(runtime, { repoId, key, owner: 'integrator', batchLimit });
  const acceptedA = await receive(rt, 'split-first-batch');
  assert.deepEqual(acceptedA.requestIds, [submittedA.id]);
  assert.equal(git(paths.web, 'rev-parse', 'HEAD'), acceptedA.commit);
  const acceptedC = await receive(rt, 'skip-conflicting-request');
  assert.deepEqual(acceptedC.requestIds, [submittedC.id]);
  assert.equal(git(paths.web, 'rev-parse', 'HEAD'), acceptedC.commit);
  assert.equal(await readFile(join(paths.web, 'independent.txt'), 'utf8'), 'C can land independently\n');
  assert.equal(JSON.parse(await readFile(join(paths.web, 'product.json'), 'utf8')).field, 'month');
  assert.equal(git(bFork.path, 'rev-parse', 'HEAD'), submittedB.candidate);
  assert.equal(JSON.parse(await readFile(join(bFork.path, 'product.json'), 'utf8')).field, 'week');

  const restarted = new LocalRuntime(rt.home);
  try {
    const blocked = restarted.store.getOverview().queue.find(q => q.id === submittedB.id);
    assert.ok(blocked?.conflictPath);
    assert.equal(blocked.state, 'blocked');
    assert.equal(blocked.sequence, submittedB.sequence);
    assert.equal(blocked.eligiblePosition, null);
    assert.match(blocked.reason!, /Merge conflict/);
    assert.equal(restarted.store.getMatrix(b.matrix.id).reason, blocked.reason);
    assert.equal((await receive(restarted, 'still-unresolved')).state, 'waiting');
    const request = { matrixId: b.matrix.id, repoId, requestId: submittedB.id };
    assert.throws(() => resolveTaskConflict(restarted, { ...request, matrixId: c.matrix.id }), { code: 'conflict_request_mismatch' });
    const listed = resolveTaskConflict(restarted, request);
    assert.deepEqual(listed.files, ['product.json']);
    assert.equal(listed.previews?.[0].path, 'product.json');
    assert.match(listed.previews?.[0].content ?? '', /<<<<<<< HEAD/);
    const content = JSON.stringify({ kind: 'web', field: 'month-or-week' });
    assert.throws(() => resolveTaskConflict(restarted, { ...request, resolutions: [{ path: '../product.json', content }] }),
      { code: 'invalid_conflict_files' });
    await writeFile(join(blocked.conflictPath, 'notes.txt'), 'Local integration edit');
    const resolveConflict = () => resolveTaskConflict(restarted, { ...request, resolutions: [{ path: 'product.json', content }] });
    assert.throws(resolveConflict, { code: 'unrelated_integration_edits' });
    assert.equal(await readFile(join(blocked.conflictPath, 'notes.txt'), 'utf8'), 'Local integration edit');
    await writeFile(join(blocked.conflictPath, 'notes.txt'), 'original\n');
    const { resolution } = resolveConflict();
    assert.equal(resolution, git(blocked.conflictPath, 'rev-parse', 'HEAD'));
    assert.deepEqual(resolveConflict(), { requestId: submittedB.id, resolution });

    // A new request arriving after the original three shows that B resumes ahead
    // of a later eligible request, even after the authority moved when C landed.
    const later = await begin('later');
    await writeFile(join(later.workspaces[0].path, 'later.txt'), 'D joined afterwards');
    const submittedLater = await submitTask(rt, { matrixId: later.matrix.id, repoId });
    const acceptedB = await receive(restarted, 'resume-original-order', 1);
    assert.deepEqual(acceptedB.requestIds, [submittedB.id]);
    assert.equal(restarted.store.getRequest(submittedLater.id).state, 'queued');
    const accepted = restarted.store.getRequest(submittedB.id);
    assert.equal(accepted.sequence, submittedB.sequence);
    assert.equal(accepted.candidate, submittedB.candidate);
    assert.equal(accepted.resolution, resolution);
    assert.equal(accepted.base, acceptedC.commit);
    git(paths.web, 'merge-base', '--is-ancestor', acceptedC.commit!, acceptedB.commit!);
    assert.equal(await readFile(join(paths.web, 'independent.txt'), 'utf8'), 'C can land independently\n');
    assert.equal(JSON.parse(await readFile(join(paths.web, 'product.json'), 'utf8')).field, 'month-or-week');
    const completed = await finishTask(restarted, { matrixId: b.matrix.id });
    assert.equal(completed.delivery.sources[repoId], acceptedB.commit);
    assert.equal((await readReceipt(rt.home, completed.delivery.evidenceId)).status, 'passed');
    const history = restarted.store.events(0, 1000).filter(e => e.entity === b.matrix.id);
    const originalConflict = history.find(e => e.event === 'request.conflict_blocked');
    assert.equal(originalConflict?.data.reason, blocked.reason);
    assert.equal(originalConflict?.data.requestId, submittedB.id);
    t.diagnostic('接收顺序 A → C → B。B 保留原请求、原登记序和冲突原因，提交解决方案后先于后来入队的请求接收。');
  } finally {
    restarted.close();
  }
});

test('batch retry recovers an already advanced Git target exactly once after SQLite publication was interrupted', async (t) => {
  const { rt, begin, paths } = await fixture(t);
  const a = await begin('toolbar'),
    b = await begin('switch');
  const repo = a.workspaces[0].repoId;
  const original = git(paths.web, 'rev-parse', 'HEAD');
  for (const task of [a, b]) {
    const path = task.matrix.id + '.txt';
    await writeFile(join(task.workspaces[0].path, path), task.matrix.title);
    const input = { matrixId: task.matrix.id, repoId: repo, paths: [path] };
    const first = await submitTask(rt, input);
    assert.equal((await submitTask(rt, input)).id, first.id);
  }
  const input = { repoId: repo, owner: 'integrator', key: 'batch-step', batchLimit: 2 };
  const originalMethod = rt.store.recordBatchAcceptance;
  rt.store.recordBatchAcceptance = () => {
    throw new Error('test fault after real Git publication');
  };
  try {
    await assert.rejects(receiveNext(rt, input), /test fault/);
  } finally {
    rt.store.recordBatchAcceptance = originalMethod;
  }
  const actual = git(paths.web, 'rev-parse', 'HEAD');
  assert.notEqual(actual, original);
  assert.equal(rt.store.getRepo(repo).trustedHead, original);
  const restarted = new LocalRuntime(rt.home);
  try {
    const recovered = await receiveNext(restarted, input);
    assert.equal(recovered.commit, actual);
    assert.equal(recovered.requestIds?.length, 2);
    assert.deepEqual(await receiveNext(restarted, input), recovered);
    const first = await finishTask(restarted, { matrixId: a.matrix.id }),
      second = await finishTask(restarted, { matrixId: b.matrix.id });
    assert.equal(first.delivery.evidenceId, second.delivery.evidenceId);
    assert.deepEqual(first.delivery.sources, second.delivery.sources);
    assert.equal(restarted.store.events(0, 500).filter((e) => e.event === 'repo.trusted').length, 1);
    assert.equal(restarted.store.events(0, 500).filter((e) => e.event === 'request.accepted').length, 2);
  } finally {
    restarted.close();
  }
});
