import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { freezeRelease, pinRelease, readFrozenRelease } from '../src/archive.ts';
import { runVerification } from '../src/evidence.ts';
import { approveProfile } from '../src/profile.ts';
import { GovernanceStore } from '../src/store.ts';

const git = (dir: string, ...args: string[]) =>
  execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
async function setup(t: TestContext, output: boolean, runtime = false) {
  const root = await mkdtemp(join(tmpdir(), 'pararepo-release-'));
  const stateRoot = join(root, 'authority'),
    workspace = join(root, 'source');
  await mkdir(stateRoot);
  await mkdir(workspace);
  const store = new GovernanceStore(join(stateRoot, 'registry.db'));
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  git(workspace, 'init', '-q');
  await writeFile(join(workspace, 'app.mjs'), "process.stdout.write('version zero')");
  await writeFile(join(workspace, '.gitattributes'), 'app.mjs export-ignore\n');
  await writeFile(
    join(workspace, 'build.mjs'),
    "import fs from 'node:fs'; fs.copyFileSync('app.mjs',process.env.PARAREPO_OUTPUT_DIR+'/app.mjs')",
  );
  await writeFile(
    join(workspace, 'probe.mjs'),
    "import fs from 'node:fs';import vm from 'node:vm';let actual='';vm.runInNewContext(fs.readFileSync(process.env.PARAREPO_INPUT_FILE,'utf8'),{process:{stdout:{write:x=>{actual=x}}}});if(actual!=='version zero')process.exit(1)",
  );
  const commit = () => {
    git(workspace, 'add', '.');
    git(
      workspace,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'Product revision',
    );
    return git(workspace, 'rev-parse', 'HEAD');
  };
  const source = commit();
  store.registerRepo({ id: 'app', authority: 'local-test-app', name: 'App', trustedHead: source });
  store.createMatrix({ id: 'release-task', title: '交付固定版本', target: 'release', repoIds: ['app'] });
  const profileDigest = await approveProfile(stateRoot, {
    id: 'release-policy',
    checks: [
      {
        id: 'build-check',
        label: 'Build actual artifact',
        stages: ['artifact'],
        argv: [process.execPath, 'build.mjs'],
        ...(output ? { output: { type: 'file' as const, path: 'app.mjs', label: 'Application' } } : {}),
      },
    ],
  });
  const runtimeProfileDigest = runtime
    ? await approveProfile(stateRoot, {
        id: 'runtime-policy',
        checks: [
          {
            id: 'run-archived-bytes',
            label: 'Inspect runtime behavior from delivered bytes',
            stages: ['artifact'],
            argv: [process.execPath, 'probe.mjs'],
          },
        ],
      })
    : undefined;
  const o = {
    stateRoot,
    store,
    releaseId: 'release-01',
    matrixId: 'release-task',
    revision: 1,
    profileDigest,
    runtimeProfileDigest,
    repositories: { app: workspace },
  };
  const pin = await pinRelease(o);
  const verify = () =>
    runVerification({
      stateRoot,
      workspace,
      stage: 'artifact',
      context: pin.context,
      profileDigest,
      sources: o.repositories,
    });
  return { stateRoot, workspace, store, pin, o, verify, source, commit };
}
test('source-only archive remains pinned across external changes and preserves export-ignore source', async (t) => {
  const x = await setup(t, false);
  await writeFile(join(x.workspace, 'app.mjs'), "process.stdout.write('version one')");
  const later = x.commit();
  x.store.observeHead({ repoId: 'app', head: later, expectedObserved: x.source });
  x.store.trustObserved({
    repoId: 'app',
    head: later,
    expectedTrusted: x.source,
    evidence: 'verified new source',
  });
  assert.deepEqual((await pinRelease(x.o)).context, x.pin.context);
  const result = await x.verify();
  assert.equal(result.status, 'passed', JSON.stringify(result));
  const options = {
    stateRoot: x.stateRoot,
    store: x.store,
    releaseId: x.pin.id,
    label: 'candidate-1',
    receiptId: result.id,
  };
  const release = await freezeRelease(options);
  assert.equal(release.qualification, 'source_only');
  assert.equal(release.sources.app, x.source);
  const content = execFileSync('tar', ['-xOf', release.links[0].reference, './app.mjs'], {
    encoding: 'utf8',
  });
  assert.equal(content, "process.stdout.write('version zero')");
  const { id } = await freezeRelease(options);
  assert.equal(id, release.id);
  assert.equal(x.store.getMatrix(x.pin.matrixId).stage, 'delivered');
  assert.equal(x.store.getOverview().artifacts[0].inUse, false);
  await assert.rejects(freezeRelease({ ...options, label: 'substituted' }), /cannot be replaced/);
});
test('runtime qualification needs separate verified execution with the exact archived output', async (t) => {
  const x = await setup(t, true, true),
    built = await x.verify();
  assert.equal(built.status, 'passed', JSON.stringify(built));
  const binary = built.checks[0].output!,
    opt = {
      stateRoot: x.stateRoot,
      store: x.store,
      releaseId: x.pin.id,
      label: 'tested-package',
      receiptId: built.id,
    };
  await assert.rejects(freezeRelease(opt), /Runtime verification/);
  const runtime = await runVerification({
    stateRoot: x.stateRoot,
    workspace: x.workspace,
    stage: 'artifact',
    profileDigest: x.o.runtimeProfileDigest!,
    context: { ...x.pin.context, inputDigest: binary.sha256 },
    inputFile: binary.path,
    sources: x.o.repositories,
  });
  assert.equal(runtime.status, 'passed', JSON.stringify(runtime));
  await assert.rejects(
    freezeRelease({ ...opt, runtimeProof: { receiptId: runtime.id, outputSha256: 'f'.repeat(64) } }),
    /exact archived output/,
  );
  const release = await freezeRelease({
    ...opt,
    runtimeProof: { receiptId: runtime.id, outputSha256: binary.sha256 },
  });
  assert.equal(release.qualification, 'runtime_verified');
  assert.equal(release.outputs[0].sha256, binary.sha256);
  assert.equal(await readFile(release.links[0].reference, 'utf8'), "process.stdout.write('version zero')");
  await chmod(release.links[0].reference, 0o600);
  await writeFile(release.links[0].reference, 'other bytes');
  assert.equal(await readFile(binary.path, 'utf8'), "process.stdout.write('version zero')");
  await assert.rejects(readFrozenRelease(x.stateRoot, x.pin.id), /damaged/);
});
test('an ordinary code request cannot publish a release; fork evidence cannot satisfy an artifact gate', async (t) => {
  const x = await setup(t, true);
  x.store.createMatrix({ id: 'dev', title: '做一项改动', repoIds: ['app'] });
  await assert.rejects(
    pinRelease({ ...x.o, matrixId: 'dev', releaseId: 'forbidden' }),
    /explicit release Matrix/,
  );
  const wrong = await runVerification({
    stateRoot: x.stateRoot,
    workspace: x.workspace,
    stage: 'fork',
    context: x.pin.context,
    profileDigest: x.o.profileDigest,
    sources: x.o.repositories,
  });
  await assert.rejects(
    freezeRelease({
      stateRoot: x.stateRoot,
      store: x.store,
      releaseId: x.pin.id,
      label: 'package',
      receiptId: wrong.id,
    }),
    /passing receipt/,
  );
  assert.equal(x.store.getOverview().artifacts.length, 0);
});
