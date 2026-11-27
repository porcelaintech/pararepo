import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { LocalRuntime } from '../src/local.ts';
import { approveProfile, digestBytes } from '../src/profile.ts';
import { runVerification } from '../src/evidence.ts';
import { desktopVersionDifference } from '../src/desktop-release.ts';
import { releaseCoverage } from '../src/archive.ts';
import { memberRelation } from '../src/facts.ts';
import { workspaceSections } from '../ui/src/overview.ts';
import {
  buildFrozenRelease,
  compareStoredPerformance,
  getRelease,
  pinReleaseForMatrix,
  setReleaseRuntimeProfile,
} from '../src/release-ops.ts';

async function project(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'release-tools-'));
  const runtime = new LocalRuntime(join(root, 'state'));
  const source = join(root, 'product');
  await mkdir(source);
  function git(...args: string[]) {
    return execFileSync('git', args, { cwd: source, encoding: 'utf8' }).trim();
  }
  git('init', '-qb', 'main');
  await writeFile(join(source, 'app.mjs'), "export const version='one';\n");
  await writeFile(
    join(source, 'package.mjs'),
    "import fs from 'node:fs'; fs.copyFileSync('app.mjs',process.env.PARAREPO_OUTPUT_DIR+'/release.mjs');",
  );
  git('add', '.');
  git(
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'First application',
  );
  const repo = await runtime.attach(source);
  const profileDigest = await approveProfile(runtime.home, {
    id: 'fixed-artifact-check',
    checks: [
      {
        id: 'build',
        label: 'Deliver module',
        stages: ['artifact'],
        argv: [process.execPath, 'package.mjs'],
        output: { type: 'file', path: 'release.mjs', label: 'Application module' },
      },
    ],
  });
  runtime.db.prepare('UPDATE roots SET profile=? WHERE id=?').run(profileDigest, repo.id);
  const matrix = runtime.store.createMatrix({
    id: 'shipping',
    title: 'Archive product',
    target: 'release',
    repoIds: [repo.id],
  });
  t.after(async () => {
    runtime.close();
    await rm(root, { recursive: true, force: true });
  });
  return { runtime, repo, matrix, git, source };
}
test('release tools pin authority sources once, freeze a verified package, and read it again after external advancement', async (t) => {
  const { runtime, repo, matrix, git, source } = await project(t);
  const request = { matrixId: matrix.id, releaseId: 'release-one' };
  runtime.store.recordStage({ matrixId: matrix.id, revision: matrix.revision, stage: 'developing' });
  const sections = () => workspaceSections(repo, runtime.overview().matrices);
  assert.deepEqual(sections().development.map(m => m.id), [matrix.id]);
  assert.deepEqual(sections().releases, []);
  const pending = runtime.store.createMatrix({
    id: 'pending-release', title: 'Wait for missing source', target: 'release', repoIds: [repo.id],
  });
  await assert.rejects(pinReleaseForMatrix(runtime, {
    matrixId: pending.id, releaseId: 'release-pending', requiredMatrixIds: ['unreceived'],
  }), /Required change is not received/);
  assert.deepEqual(sections().releases, []);
  const pin = await pinReleaseForMatrix(runtime, request);
  assert.deepEqual(sections().development.map(m => m.id), [pending.id]);
  assert.deepEqual(sections().releases.map(m => [m.id, m.releaseProgress]), [[matrix.id, 'source_fixed']]);
  assert.equal(pin.context.sourceIds[repo.id], repo.trustedHead);
  assert.equal((await getRelease(runtime, { releaseId: pin.id })).frozen, null);
  await writeFile(join(source, 'app.mjs'), "export const version='two';\n");
  git('add', 'app.mjs');
  git(
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'External update',
  );
  assert.deepEqual((await pinReleaseForMatrix(runtime, request)).context, pin.context);
  const frozen = await buildFrozenRelease(runtime, { releaseId: pin.id, label: 'demo-1' });
  assert.equal(frozen.qualification, 'verified_outputs');
  assert.equal(await readFile(frozen.links[0].reference, 'utf8'), "export const version='one';\n");
  assert.equal(runtime.store.getMatrix(matrix.id).delivery?.evidenceId, frozen.id);
  assert.deepEqual(sections().releases, []);
  assert.deepEqual(sections().history.map(m => m.id), [matrix.id]);
  assert.equal(runtime.overview().artifacts[0]?.label, 'demo-1');
  assert.equal((await getRelease(runtime, { releaseId: pin.id })).frozen?.id, frozen.id);
  assert.equal((await buildFrozenRelease(runtime, { releaseId: pin.id, label: 'demo-1' })).id, frozen.id);
  await assert.rejects(
    buildFrozenRelease(runtime, { releaseId: pin.id, label: 'another' }),
    /cannot be replaced/,
  );
});
test('new pin requires a release Matrix and verified current authority; failed checks leave the version unsealed', async (t) => {
  const { runtime, repo, matrix, git, source } = await project(t);
  const ordinary = runtime.store.createMatrix({
    id: 'dev',
    title: 'Edit source',
    target: 'repo_accepted',
    repoIds: [repo.id],
  });
  await assert.rejects(
    pinReleaseForMatrix(runtime, { matrixId: ordinary.id, releaseId: 'denied' }),
    /release Matrix/,
  );
  const failing = await approveProfile(runtime.home, {
    id: 'checks-fail',
    checks: [
      {
        id: 'actual',
        label: 'Execution',
        stages: ['artifact'],
        argv: [process.execPath, '-e', 'process.exit(5)'],
      },
    ],
  });
  runtime.db.prepare('UPDATE roots SET profile=? WHERE id=?').run(failing, repo.id);
  const pin = await pinReleaseForMatrix(runtime, { matrixId: matrix.id, releaseId: 'can-fail' });
  await assert.rejects(
    buildFrozenRelease(runtime, { releaseId: pin.id, label: 'not ready' }),
    /validation failed \([a-f0-9]{64}\)/,
  );
  assert.equal((await getRelease(runtime, { releaseId: pin.id })).frozen, null);
  await writeFile(join(source, 'app.mjs'), 'export default 2;');
  git('add', 'app.mjs');
  git(
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'External update',
  );
  await assert.rejects(
    pinReleaseForMatrix(runtime, { matrixId: matrix.id, releaseId: 'pending' }),
    /External source/,
  );
});
test('stored performance comparisons reload the real fixture-calibrated receipts', async (t) => {
  const { runtime, repo, source } = await project(t);
  const inputFile = join(source, 'not-in-git-fixture');
  await writeFile(inputFile, 'one sample');
  const digest = await approveProfile(runtime.home, {
    id: 'timing',
    checks: [
      {
        id: 'bench',
        label: 'Timed command',
        stages: ['integration'],
        argv: [process.execPath, '-e', "require('fs').readFileSync(process.env.PARAREPO_INPUT_FILE)"],
        metric: { name: 'read fixed fixture', unit: 'ms' },
      },
    ],
  });
  const context = {
    inputDigest: digestBytes('one sample'),
    environmentId: 'isolated',
    matrixRevision: 'bench',
    sourceIds: { [repo.id]: repo.trustedHead! },
  };
  const receipt = await runVerification({
    stateRoot: runtime.home,
    workspace: source,
    profileDigest: digest,
    context,
    stage: 'integration',
    inputFile,
  });
  const result = await compareStoredPerformance(runtime, {
    beforeId: receipt.id,
    afterId: receipt.id,
    checkId: 'bench',
  });
  assert.equal(result.changePercent, 0);
  assert.equal(result.inputDigest, context.inputDigest);
});

test('runtime qualification requires the owner-designated proof profile and checks actual shipped bytes', async (t) => {
  const { runtime, repo, matrix } = await project(t);
  const digest = await approveProfile(runtime.home, {
    id: 'runtime-proof',
    checks: [
      {
        id: 'probe',
        label: 'Load actual module',
        stages: ['artifact'],
        argv: [
          process.execPath,
          '--input-type=module',
          '-e',
          "import fs from 'node:fs'; const url='data:text/javascript;base64,'+fs.readFileSync(process.env.PARAREPO_INPUT_FILE).toString('base64');if ((await import(url)).version!=='one') process.exit(2);",
        ],
      },
    ],
  });
  const request = { matrixId: matrix.id, releaseId: 'run-one', runtimeProfileDigest: digest };
  await assert.rejects(pinReleaseForMatrix(runtime, request), /designated by the repository owner/);
  await setReleaseRuntimeProfile(runtime, { repoId: repo.id, profileDigest: digest });
  const pin = await pinReleaseForMatrix(runtime, request);
  const release = await buildFrozenRelease(runtime, { releaseId: pin.id, label: 'tested' });
  assert.equal(release.qualification, 'runtime_verified');
  assert.equal(release.runtimeOutputSha256, release.outputs[0].sha256);
  assert.ok(release.runtimeEvidenceId);
});

test('release pins its named scope while a separate frontend worktree keeps changing', async (t) => {
  const { runtime, repo, source } = await project(t);
  const {
    workspaces: [ui],
  } = await runtime.begin({
    id: 'frontend-next',
    title: 'Next frontend',
    sessionId: 'codex:next',
    repoPaths: [source],
  });
  await writeFile(join(ui.path, 'screen.css'), 'h1 { color: green; }');
  const { verifyAllChanges } = await import('../scripts/package.mjs');
  const env = process.env.PARAREPO_HOME;
  process.env.PARAREPO_HOME = runtime.home;
  try {
    const coverage = await verifyAllChanges(source);
    assert.equal(coverage.head, repo.trustedHead);
    assert.deepEqual(
      coverage.excluded.map((m) => m.matrixId),
      ['frontend-next'],
    );
    const req = { matrixId: 'shipping', releaseId: 'while-ui-edits' };
    const waiting = runtime.store.createMatrix({
      id: 'waiting-for-ui',
      title: 'Require frontend',
      target: 'release',
      repoIds: [repo.id],
    });
    const waitingReq = { matrixId: waiting.id, releaseId: 'requires-ui' };
    await assert.rejects(
      pinReleaseForMatrix(runtime, { ...waitingReq, requiredMatrixIds: ['frontend-next'] }),
      /not received/,
    );
    await assert.rejects(pinReleaseForMatrix(runtime, waitingReq), /not received/);
    await assert.rejects(
      pinReleaseForMatrix(runtime, { ...waitingReq, requiredMatrixIds: [] }),
      /differ from/,
    );
    const pin = await pinReleaseForMatrix(runtime, req);
    await writeFile(join(ui.path, 'screen.css'), 'h1 { color: red; }');
    assert.deepEqual(pin.coverage?.[repo.id], coverage);
    const frozen = await buildFrozenRelease(runtime, { releaseId: pin.id, label: 'pinned product' });
    assert.deepEqual(frozen.sources, pin.context.sourceIds);
    assert.equal(await readFile(join(ui.path, 'screen.css'), 'utf8'), 'h1 { color: red; }');
  } finally {
    if (env === undefined) delete process.env.PARAREPO_HOME;
    else process.env.PARAREPO_HOME = env;
  }
});

test('default desktop releases report fixed submissions missing a receipt before pinning', async (t) => {
  const { runtime, repo, source } = await project(t);
  const { matrix: pending, workspaces: [fork] } = await runtime.begin({
    id: 'verified-later',
    title: 'Fixed candidate',
    sessionId: 'codex:work',
    repoPaths: [source],
  });
  await writeFile(join(fork.path, 'app.mjs'), "export const version='two';\n");
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qam', 'Fix'], {
    cwd: fork.path,
  });
  const candidate = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fork.path, encoding: 'utf8' }).trim();
  runtime.writeJournal('submitted-source:' + pending.digest + ':' + repo.id, candidate);
  runtime.store.recordStage({ matrixId: pending.id, revision: pending.revision, stage: 'validating' });
  runtime.store.recordStage({ matrixId: pending.id, revision: pending.revision, stage: 'blocked', reason: 'Check failed' });
  const desktop = runtime.store.createMatrix({
    id: 'full-desktop',
    title: 'Install all changes',
    target: 'release',
    deliveryRequirement: 'installed_desktop',
    repoIds: [repo.id],
  });
  await assert.rejects(
    pinReleaseForMatrix(runtime, { matrixId: desktop.id, releaseId: 'full-desktop' }),
    /missing acceptance receipts: verified-later \(blocked\)/,
  );
  const { verifyAllChanges } = await import('../scripts/package.mjs');
  const env = process.env.PARAREPO_HOME;
  process.env.PARAREPO_HOME = runtime.home;
  try {
    await assert.rejects(verifyAllChanges(source), /missing acceptance receipts: verified-later/);
  } finally {
    if (env === undefined) delete process.env.PARAREPO_HOME;
    else process.env.PARAREPO_HOME = env;
  }
  assert.equal(runtime.store.getMatrix(desktop.id).delivery, null);
});

test('native MCP keeps using the modules that were loaded before a desktop update', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'native-mcp-upgrade-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const files = ['src', 'scripts', 'packaging', 'package.json'];
  await Promise.all(files.map(name => cp(fileURLToPath(new URL('../' + name, import.meta.url)),
    join(directory, name), { recursive: true })));
  const child = spawn(process.execPath, [join(directory, 'src', 'cli.ts'), 'mcp'], {
    env: { ...process.env, PARAREPO_HOME: join(directory, 'state') },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const closed = once(child, 'close');
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const call = async (id: number, method: string, params: object) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const reply = await replies.next();
    assert.equal(reply.done, false);
    return JSON.parse(reply.value!);
  };
  try {
    const init = await call(1, 'initialize', { protocolVersion: '2025-03-26' });
    assert.equal(init.result.serverInfo.name, 'pararepo');
    const release = { name: 'pararepo_release_show', arguments: { releaseId: 'never-pinned' } };
    await writeFile(join(directory, 'src', 'release-ops.ts'), "throw new Error('Code from replacement bundle');");
    const answer = await call(2, 'tools/call', release);
    assert.equal(answer.result.isError, true);
    assert.match(answer.result.content[0].text, /pin\.ref/);
    assert.doesNotMatch(answer.result.content[0].text, /replacement bundle/);
  } finally {
    child.stdin.end();
    await closed;
  }
});

test('an exact installed desktop baseline uses its pinned receipts for updated files', async (t) => {
  const { runtime, repo, source, git } = await project(t);
  const store = runtime.store;
  const accepted = async (id: string, newValue: string) => {
    const base = git('rev-parse', 'HEAD');
    const matrix = store.createMatrix({ id, title: id, repoIds: [repo.id] });
    await writeFile(join(source, 'app.mjs'), newValue);
    git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qam', id);
    const head = git('rev-parse', 'HEAD');
    store.enqueue({
      id: 'request-' + id, matrixId: matrix.id, revision: matrix.revision, repoId: repo.id,
      base, candidate: head, evidenceId: 'fork-' + id,
    });
    const claim = store.claimNext({ owner: 'tester', key: id })!;
    store.recordBatchAcceptance({
      claimId: claim.claimId, token: claim.token, oldHead: base, newHead: head,
      receipts: [{ requestId: claim.requests[0].id, candidate: head, acceptedHead: head, evidenceId: 'integration-' + id }],
    });
    return head;
  };
  const first = await accepted('first-ui', "export const version='two';\n");
  const latest = await accepted('later-ui', "export const version='three';\n");
  const { matrices } = store.getOverview();
  assert.equal(memberRelation(runtime, store.getMatrix('first-ui'), repo.id, latest, latest), 'unknown');
  const scope = releaseCoverage(store, repo.id, source, latest);
  assert.equal(scope.received.length, 2);
  assert.deepEqual(desktopVersionDifference(runtime, repo.id, scope, latest, matrices), { missing: [], unknown: [] });
  const mismatchedReceipt = { ...scope, received: scope.received.map(member =>
    member.matrixId === 'first-ui' ? { ...member, source: latest } : member) };
  assert.deepEqual(desktopVersionDifference(runtime, repo.id, mismatchedReceipt, latest, matrices).unknown,
    [{ matrixId: 'first-ui', revision: 1 }]);
  const olderScope = releaseCoverage(store, repo.id, source, first);
  assert.deepEqual(desktopVersionDifference(runtime, repo.id, olderScope, latest, matrices), {
    missing: [{ matrixId: 'later-ui', revision: 1 }],
    unknown: [{ matrixId: 'first-ui', revision: 1 }],
  });
});

test('a desktop installation mandate cannot be closed by an otherwise valid source receipt', async (t) => {
  const { runtime, repo, source } = await project(t);
  const m = runtime.store.createMatrix({
    id: 'desktop',
    title: 'Install local app',
    target: 'release',
    deliveryRequirement: 'installed_desktop',
    repoIds: [repo.id],
  });
  const pin = await pinReleaseForMatrix(runtime, { matrixId: m.id, releaseId: 'desktop-expected' });
  assert.equal(pin.deliveryRequirement, 'installed_desktop');
  const r = await runVerification({
    stateRoot: runtime.home,
    workspace: source,
    stage: 'artifact',
    sources: { [repo.id]: source },
    profileDigest: pin.profileDigest,
    context: pin.context,
  });
  assert.equal(r.status, 'passed');
  const { freezeRelease } = await import('../src/archive.ts');
  await assert.rejects(
    freezeRelease({
      stateRoot: runtime.home,
      store: runtime.store,
      releaseId: pin.id,
      receiptId: r.id,
      label: 'local',
    }),
    /requires a verified DMG/,
  );
  assert.equal(runtime.store.getMatrix(m.id).delivery, null);
  assert.equal((await getRelease(runtime, { releaseId: pin.id })).frozen, null);
  // Exercise the artifact layer after a trusted builder returned its files.
  // Only a live installation is eligible to finish the separate desktop obligation.
  const dmgPath = join(runtime.home, 'fixture.dmg'),
    guideName = '00 安装指南 - Pararepo 0.1.2.pdf',
    guidePath = join(runtime.home, guideName),
    manifestPath = join(runtime.home, 'fixture.json');
  await writeFile(dmgPath, 'installer fixture');
  await writeFile(guidePath, 'installation guide fixture');
  await writeFile(manifestPath, '{}');
  await freezeRelease({
    stateRoot: runtime.home,
    store: runtime.store,
    releaseId: pin.id,
    receiptId: r.id,
    label: 'local',
    desktopPackage: { dmgPath, guidePath, manifestPath },
  });
  await rm(guidePath);
  const staged = await getRelease(runtime, { releaseId: pin.id });
  const active = workspaceSections(repo, runtime.overview().matrices).releases;
  assert.deepEqual(active.map(matrix => [matrix.id, matrix.releaseProgress]), [[m.id, 'awaiting_installation']]);
  assert.equal(staged.installation, null);
  assert.equal(
    staged.frozen?.outputs.some((o) => o.checkId === 'desktop.dmg'),
    true,
  );
  const guide = staged.frozen?.links.find(link => link.label === guideName);
  assert.ok(guide?.reference.endsWith('.pdf'));
  assert.equal(await readFile(guide.reference, 'utf8'), 'installation guide fixture');
  assert.equal(runtime.store.getMatrix(m.id).delivery, null);
  assert.equal(
    (await buildFrozenRelease(runtime, { releaseId: pin.id, label: 'local' })).id,
    staged.frozen?.id,
  );
  assert.equal(runtime.store.getMatrix(m.id).delivery, null);
});
