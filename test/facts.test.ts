import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { LocalRuntime } from '../src/local.ts';
import { approveProfile, digestBytes, portableWebProfile } from '../src/profile.ts';
import { runVerification } from '../src/evidence.ts';
import { submitTask, receiveNext, finishTask, reviewExternal } from '../src/workflow.ts';
import { pinReleaseForMatrix, buildFrozenRelease } from '../src/release-ops.ts';
import {
  publishResult,
  readDependencies,
  revokePublishedResult,
  observeInstalledUse,
  setProjectCapacity,
} from '../src/facts.ts';
import {
  withVerificationCapacity,
  inspectVerificationCapacity,
  reconcileVerificationCapacity,
} from '../src/verification-capacity.ts';
import { setTimeout as delay } from 'node:timers/promises';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pararepo-facts-'))),
    cwd = join(dir, 'web'),
    rt = new LocalRuntime(join(dir, 'state'));
  t.after(async () => {
    rt.close();
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(join(cwd, 'test'), { recursive: true });
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'config', 'user.name', 'Test');
  git(cwd, 'config', 'user.email', 'test@example.invalid');
  git(cwd, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(cwd, 'index.html'), '<p>original</p>');
  const src =
    "import fs from 'node:fs'; fs.copyFileSync('index.html', process.env.PARAREPO_OUTPUT_DIR+'/result.html');";
  for (const s of ['fork', 'integration', 'artifact'])
    await writeFile(join(cwd, 'test', 'pararepo.' + s + '.mjs'), src);
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'initial');
  const repo = await rt.attach(cwd),
    profile = await approveProfile(rt.home, portableWebProfile());
  rt.db.prepare('UPDATE roots SET profile=? WHERE id=?').run(profile, repo.id);
  async function develop(id: string, name: string, content: string) {
    const {
      matrix,
      workspaces: [b],
    } = await rt.begin({ id, title: id, repoPaths: [cwd] });
    await writeFile(join(b.path, name), content);
    await submitTask(rt, { matrixId: id, repoId: b.repoId, paths: [name] });
    await receiveNext(rt, { repoId: b.repoId, key: 'receive-' + id });
    await finishTask(rt, { matrixId: id });
    return matrix;
  }
  return { dir, cwd, rt, repo, profile, develop };
}
test('publish a committed intermediate contract and open it from the dependent Matrix before the producer finishes', async (t) => {
  const { rt, repo, cwd } = await fixture(t);
  const {
    matrix,
    workspaces: [b],
  } = await rt.begin({ id: 'schema', title: '固定接口定义', repoPaths: [cwd] });
  const dependency = {
    producerId: matrix.id,
    revision: 1,
    outputKey: 'api-schema',
    qualification: 'fixed_file',
  };
  const consumer = await rt.begin({
    id: 'search',
    title: '实现搜索界面',
    repoPaths: [cwd],
    dependencies: [dependency],
  });
  const input = {
    matrixId: matrix.id,
    revision: 1,
    repoId: repo.id,
    outputKey: 'api-schema',
    qualification: 'fixed_file' as const,
    path: 'schema.json',
  };
  assert.equal((await readDependencies(rt, { matrixId: 'search' }))[0].state, 'waiting');
  await writeFile(join(b.path, 'schema.json'), '{"fields":["month"]}');
  await assert.rejects(publishResult(rt, input), /uncommitted/);
  git(b.path, 'add', 'schema.json');
  git(b.path, 'commit', '-qm', 'Publish interface');
  await assert.rejects(publishResult(rt, { ...input, path: '../other.json' }), /relative/);
  const published = await publishResult(rt, input);
  assert.equal((await publishResult(rt, input)).evidenceId, published.evidenceId);
  const [resolution] = await readDependencies(rt, { matrixId: consumer.matrix.id });
  assert.equal(resolution.state, 'ready');
  assert.equal(await readFile(resolution.reference!, 'utf8'), '{"fields":["month"]}');
  assert.equal(rt.store.getMatrix(matrix.id).stage, 'developing');
  await assert.rejects(
    publishResult(rt, { ...input, qualification: 'accepted_source' }),
    /not been accepted/,
  );
  revokePublishedResult(rt, { ...input, reason: '用户修订接口' });
  assert.equal((await readDependencies(rt, { matrixId: 'search' }))[0].state, 'revoked');
});
test('installed static results are matched against frozen bytes; a later change is missing and a reverted contribution stays unknown', async (t) => {
  const { rt, repo, cwd, dir, develop } = await fixture(t);
  await develop('first', 'index.html', '<p>first actual product</p>');
  const accepted = await publishResult(rt, {
    matrixId: 'first',
    revision: 1,
    repoId: repo.id,
    outputKey: 'accepted',
    qualification: 'accepted_source',
  });
  assert.equal(accepted.source, rt.store.getRepo(repo.id).trustedHead);
  const delivery = await publishResult(rt, {
    matrixId: 'first',
    revision: 1,
    repoId: repo.id,
    outputKey: 'static-view',
    qualification: 'delivered_result',
  });
  assert.equal(await readFile(delivery.reference!, 'utf8'), '<p>first actual product</p>');
  await rt.begin({ id: 'ship', title: '明确归档', repoPaths: [cwd], target: 'release' });
  await pinReleaseForMatrix(rt, { matrixId: 'ship', releaseId: 'candidate' });
  const frozen = await buildFrozenRelease(rt, { releaseId: 'candidate', label: 'v1' });
  await assert.rejects(
    observeInstalledUse(rt, { releaseId: 'candidate', installedPath: frozen.links[0].reference }),
    /outside/,
  );
  const installed = join(dir, 'served.html');
  await writeFile(installed, 'different result');
  await assert.rejects(
    observeInstalledUse(rt, { releaseId: 'candidate', installedPath: installed }),
    /does not match/,
  );
  await copyFile(frozen.links[0].reference, installed);
  await develop('new-filter', 'filter.txt', 'French');
  const first = await observeInstalledUse(rt, { releaseId: 'candidate', installedPath: installed });
  assert.equal(first.relations.find((r) => r.matrixId === 'first')?.relation, 'included');
  assert.equal(first.relations.find((r) => r.matrixId === 'new-filter')?.relation, 'not_included');
  assert.equal(rt.store.getRepo(repo.id).versionDiff?.missing[0].matrixId, 'new-filter');
  await writeFile(join(cwd, 'index.html'), '<p>original</p>');
  git(cwd, 'add', 'index.html');
  git(cwd, 'commit', '-qm', 'Restore earlier product');
  await reviewExternal(rt, { repoId: repo.id });
  const second = await observeInstalledUse(rt, { releaseId: 'candidate', installedPath: installed });
  assert.equal(second.relations.find((r) => r.matrixId === 'first')?.relation, 'unknown');
  assert.equal(rt.store.getRepo(repo.id).versionDiff?.unknown?.[0].matrixId, 'first');
  assert.equal(rt.store.getRepo(repo.id).versionDiff?.missing[0].matrixId, 'new-filter');
});
test('configured capacity constrains a real approved verification; enlarging it admits the waiting check', async (t) => {
  const { rt, repo, cwd, profile } = await fixture(t);
  setProjectCapacity(rt, { repoId: repo.id, slots: 1 });
  let release!: () => void, acquired!: () => void;
  const lock = new Promise<void>((ok) => (release = ok)),
    started = new Promise<void>((ok) => (acquired = ok));
  const holder = withVerificationCapacity(rt.home, [repo.id], async () => {
    acquired();
    await lock;
  });
  try {
    await started;
    const actual = runVerification({
      stage: 'fork',
      stateRoot: rt.home,
      workspace: cwd,
      profileDigest: profile,
      context: {
        matrixRevision: 'capacity-test',
        sourceIds: { [repo.id]: repo.trustedHead! },
        inputDigest: digestBytes(''),
        environmentId: 'test',
      },
    });
    for (
      let n = 0;
      n < 50 && !inspectVerificationCapacity(rt.home).jobs.some((j) => j.phase === 'queued');
      n++
    )
      await delay(20);
    assert.deepEqual(
      inspectVerificationCapacity(rt.home).jobs.map((j) => j.phase),
      ['active', 'queued'],
    );
    setProjectCapacity(rt, { repoId: repo.id, slots: 2 });
    assert.equal((await actual).status, 'passed');
    assert.equal(inspectVerificationCapacity(rt.home).jobs.length, 1);
  } finally {
    release();
    await holder;
  }
});

test('after a verification controller exits abruptly its active slot remains visible until inspected and reconciled', async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'pararepo-ci-interrupt-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const moduleURL = new URL('../src/verification-capacity.ts', import.meta.url).href;
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `import {withVerificationCapacity} from ${JSON.stringify(moduleURL)}; await withVerificationCapacity(process.argv[1],['web'],async()=>{process.exit(0)});`,
      home,
    ],
    { stdio: 'pipe' },
  );
  const [job] = inspectVerificationCapacity(home).jobs;
  assert.equal(job.phase, 'recovery_required');
  await assert.rejects(
    withVerificationCapacity(home, ['web'], async () => true),
    /needs reconciliation/,
  );
  reconcileVerificationCapacity(
    home,
    job.id,
    'Test controller exited before spawning any checked program; process exit independently observed.',
  );
  assert.equal(await withVerificationCapacity(home, ['web'], async () => 42), 42);
});

test('scoped inputs reject an omitted or stale design even after its consumer queued, and preserve an accepted revision', async t => {
  const {rt, cwd, repo} = await fixture(t);
  const consumer = 'dialog-implementation';
  const {workspaces:[work]} = await rt.begin({id:consumer, title:consumer, repoPaths:[cwd]});
  await writeFile(join(work.path,'index.html'),'<p>new dialog</p>');
  await submitTask(rt,{matrixId:consumer,repoId:repo.id});

  const scope = {outputKey:'dialog-design', qualification:'fixed_file' as const, paths:['index.html']};
  const {matrix,workspaces:[design]} = await rt.begin({
    id:'design',title:'design',target:'research',repoPaths:[cwd],outputScopes:[scope],
  });
  await assert.rejects(receiveNext(rt,{repoId:repo.id,key:'old-queue'}), /Reconcile dialog-design/);
  assert.equal(rt.store.getMatrix(consumer).acceptedSources[repo.id], undefined);
  const submit = () => submitTask(rt,{matrixId:consumer,repoId:repo.id});
  await assert.rejects(submit(), /Reconcile dialog-design/);
  await writeFile(join(design.path,'design.txt'),'final dialog');
  git(design.path,'add','design.txt');
  git(design.path,'commit','-qm','Fixed design');
  const output = await publishResult(rt,{
    matrixId:matrix.id,revision:1,repoId:repo.id,qualification:'fixed_file',outputKey:scope.outputKey,path:'design.txt',
  });
  const revise = (revision:number, sha256:string) => rt.store.reviseMatrix({
    id:consumer,expectedRevision:revision,reason:'Reconcile source',dependencies:[{...output.dependency,sha256}],
  });
  revise(1,'a'.repeat(64));
  await assert.rejects(submit(), /Reconcile dialog-design/);
  const fixed = revise(2,output.sha256!);
  await submit();
  await receiveNext(rt,{repoId:repo.id,key:'pinned-queue'});
  await finishTask(rt,{matrixId:consumer});
  rt.store.reviseMatrix({id:matrix.id,expectedRevision:1,reason:'New draft'});
  const previous = rt.overview().matrices.find(m=>m.id===consumer)!;
  assert.equal(previous.digest,fixed.digest);
  assert.equal(previous.stage,'delivered');
  assert.equal(previous.inputUpdates?.[0].revision,2);
});
