import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { runVerification } from '../src/evidence.ts';
import {
  detectProjectProfile,
  optimizedPararepoProfile,
  requiresRequirementCheck,
  strengthenProjectProfile,
} from '../src/project-profile.ts';
import { approveProfile, digestBytes, loadApprovedProfile } from '../src/profile.ts';
import type { Stage } from '../src/profile.ts';

async function project(t: TestContext, files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'pararepo-auto-project-')),
    repo = join(root, 'repo'),
    state = join(root, 'state');
  await mkdir(repo);
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-qb', 'main');
  for (const [path, bytes] of Object.entries(files)) {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), bytes);
  }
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
    'First product',
  );
  const head = git('rev-parse', 'HEAD');
  const run = (profileDigest: string, stage: Stage = 'integration', commit = head) =>
    runVerification({
      workspace: repo,
      stateRoot: state,
      profileDigest,
      stage,
      context: {
        sourceIds: { app: commit },
        matrixRevision: 'fixed-requirement',
        environmentId: 'isolated-local',
        inputDigest: digestBytes(''),
      },
    });
  return { root, repo, state, head, git, run };
}
async function diagnostics(state: string, check: { logDigests: string[]; failure?: string }) {
  return (
    (check.failure ?? '') +
    ' ' +
    (check.logDigests[1]
      ? await readFile(join(state, 'verification', 'blobs', check.logDigests[1]), 'utf8')
      : '')
  );
}
test('stock authority verification includes the publication guard when present in the fixed commit', async t => {
  const current = optimizedPararepoProfile()!;
  const authority = current.checks.find(check => check.id === 'repository-authority')!;
  const old = structuredClone(current);
  old.id = 'auto-pararepo-offline-v2';
  old.checks.find(check => check.id === authority.id)!.sourceInputs = [
    'package.json', 'src/git.ts', 'src/store.ts', 'src/workspaces.ts', 'test/store.test.ts', 'test/workspaces.test.ts',
  ];
  assert.deepEqual(optimizedPararepoProfile(old), current);
  old.checks[0].label = 'Custom policy';
  assert.equal(optimizedPararepoProfile(old), undefined);
  assert.equal(optimizedPararepoProfile(current), undefined);

  const fixture = await project(t, {
    'package.json':'{"type":"module"}',
    'test/store.test.ts':'',
    'test/workspaces.test.ts':"import assert from 'node:assert/strict'; import {existsSync} from 'node:fs'; assert.equal(existsSync('src/publication-protection.ts'), false);",
  });
  const profile = await approveProfile(fixture.state, {id:current.id, checks:[authority]});
  await mkdir(join(fixture.repo, 'src'));
  await writeFile(join(fixture.repo, 'src/publication-protection.ts'), "export const protectedTarget = 'main';");
  await writeFile(join(fixture.repo, 'test/workspaces.test.ts'),
    "import assert from 'node:assert/strict'; const guard = await import('../src/publication-protection.ts'); assert.equal(guard.protectedTarget, 'main');");
  fixture.git('add', '.');
  fixture.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Protect target');
  for (const commit of [fixture.head, fixture.git('rev-parse', 'HEAD')]) {
    const result = await fixture.run(profile, 'integration', commit);
    assert.equal(result.status, 'passed', await diagnostics(fixture.state, result.checks[0]));
  }
});

test('fixed conventional single HTML page is auto-detected and delivered with its local CSS and script', async (t) => {
  const x = await project(t, {
    'index.html':
      '<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body><button id="btn">Run</button><script src="./app.js"></script></body></html>',
    'style.css': '#btn {color: red}',
    'app.js': "document.getElementById('btn').onclick=event=>{event.target.textContent='Complete'}",
  });
  await writeFile(join(x.repo, 'package.json'), JSON.stringify({ scripts: { test: 'node fake.mjs' } }));
  const d = await detectProjectProfile(x.repo, x.head);
  assert.equal(d.kind, 'static-web');
  assert.ok(d.needsRequirementCheck);
  const base = await approveProfile(x.state, d.profile);
  const receipt = await x.run(base);
  assert.equal(receipt.status, 'passed', await diagnostics(x.state, receipt.checks[0]));
  const html = await readFile(receipt.checks[0].output!.path, 'utf8');
  assert.match(html, /Run/);
  assert.doesNotMatch(html, /src=["']\.\/app\.js["']/);
});
test('existing npm test and build scripts run on the exact source and yield a portable HTML artifact', async (t) => {
  const x = await project(t, {
    'package.json': JSON.stringify({
      name: 'sample',
      version: '1.0.0',
      scripts: { test: 'node check.cjs', build: 'node compile.cjs' },
    }),
    'check.cjs': "require('assert').equal(require('fs').readFileSync('app.txt','utf8'),'42')",
    'app.txt': '42',
    'index.html': '<!doctype html><p>template</p>',
    'compile.cjs':
      "const fs=require('fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/index.html','<!doctype html><html><head></head><body><p>Value '+fs.readFileSync('app.txt','utf8')+'</p></body></html>')",
  });
  const d = await detectProjectProfile(x.repo, x.head);
  assert.equal(d.kind, 'npm');
  assert.deepEqual(
    d.profile.checks.map((c) => c.id),
    ['npm-test', 'npm-build'],
  );
  const digest = await approveProfile(x.state, d.profile);
  const result = await x.run(digest);
  for (const c of result.checks) assert.equal(c.status, 'passed', await diagnostics(x.state, c));
  assert.match(await readFile(result.checks[1].output!.path, 'utf8'), /Value 42/);
});
test('unknown project accepts a Matrix-specific offline check without removing previously bound obligations', async (t) => {
  const x = await project(t, { 'hello.txt': 'actual example' });
  const d = await detectProjectProfile(x.repo, x.head);
  assert.equal(d.kind, 'needs-requirement-check');
  const base = await approveProfile(x.state, d.profile);
  assert.ok(requiresRequirementCheck(d.profile));
  const extra = {
    id: 'reading',
    label: 'Read the specified output',
    stages: ['fork', 'integration'] as Stage[],
    program:
      "import fs from 'node:fs';const bytes=fs.readFileSync('hello.txt'); if(bytes.toString()!=='actual example')process.exit(7);fs.writeFileSync(process.env.PARAREPO_OUTPUT_DIR+'/example.txt',bytes);",
    output: { type: 'file' as const, path: 'example.txt', label: 'Delivered data' },
  };
  const added = await strengthenProjectProfile(x.state, base, [extra]);
  const policies = await loadApprovedProfile(x.state, added);
  assert.deepEqual(policies.checks[0], d.profile.checks[0]);
  assert.equal(requiresRequirementCheck(policies), false);
  assert.equal(requiresRequirementCheck(policies, 'artifact'), true);
  assert.equal(await strengthenProjectProfile(x.state, added, [extra]), added);
  await assert.rejects(
    strengthenProjectProfile(x.state, added, [{ ...extra, program: 'process.exit(0)' }]),
    /cannot be replaced/,
  );
  const result = await x.run(added);
  assert.equal(result.status, 'passed', JSON.stringify(result));
  assert.equal(await readFile(result.checks[1].output!.path, 'utf8'), 'actual example');
});
test('existing three portable stage contracts continue to bind unchanged', async (t) => {
  const x = await project(t, {
    'test/pararepo.fork.mjs': '',
    'test/pararepo.integration.mjs': '',
    'test/pararepo.artifact.mjs': '',
  });
  assert.equal((await detectProjectProfile(x.repo, x.head)).kind, 'portable');
  assert.equal((await detectProjectProfile(x.repo, null)).kind, 'needs-requirement-check');
});

async function lockedNpmFixture(t: TestContext) {
  const temp = await mkdtemp(join(tmpdir(), 'pararepo-npm-cache-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const cache = join(temp, 'cache'),
    pkg = join(temp, 'package'),
    tgz = join(temp, 'dep.tgz');
  await mkdir(pkg);
  await writeFile(
    join(pkg, 'package.json'),
    JSON.stringify({ name: 'local-proof', version: '1.0.0', main: 'index.cjs' }),
  );
  await writeFile(join(pkg, 'index.cjs'), "module.exports='accepted-fixture';");
  execFileSync('tar', ['-czf', tgz, '-C', temp, 'package']);
  const bytes = await readFile(tgz),
    hash = createHash('sha512').update(bytes).digest(),
    hex = hash.toString('hex');
  const file = join(
    cache,
    '_cacache',
    'content-v2',
    'sha512',
    hex.slice(0, 2),
    hex.slice(2, 4),
    hex.slice(4),
  );
  const manifest = {
    name: 'example',
    version: '1.0.0',
    scripts: { test: 'node check.cjs' },
    dependencies: { 'local-proof': '1.0.0' },
  };
  const entry = {
    name: 'local-proof',
    version: '1.0.0',
    resolved: 'https://registry.npmjs.org/local-proof/-/local-proof-1.0.0.tgz',
    integrity: 'sha512-' + hash.toString('base64'),
  };
  const files = {
    'package.json': JSON.stringify(manifest),
    'package-lock.json': JSON.stringify({
      name: 'example',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: { '': manifest, 'node_modules/local-proof': entry },
    }),
    'check.cjs': "if(require('local-proof')!=='accepted-fixture')process.exit(2)",
  };
  const previous = process.env.PARAREPO_OFFLINE_NPM_CACHE;
  t.after(() => {
    if (previous === undefined) delete process.env.PARAREPO_OFFLINE_NPM_CACHE;
    else process.env.PARAREPO_OFFLINE_NPM_CACHE = previous;
  });
  process.env.PARAREPO_OFFLINE_NPM_CACHE = cache;
  return { file, bytes, files };
}

test('locked npm dependencies come from verified offline cache bytes; missing bytes are reported as unavailable', async (t) => {
  const { file, bytes, files } = await lockedNpmFixture(t);
  const x = await project(t, files);
  const digest = await approveProfile(x.state, (await detectProjectProfile(x.repo, x.head)).profile);
  const missing = await x.run(digest);
  assert.equal(missing.status, 'blocked');
  assert.match(missing.checks[0].failure ?? '', /offline cache/);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, bytes);
  const result = await x.run(digest);
  assert.equal(result.status, 'passed', await diagnostics(x.state, result.checks[0]));
});

test('a previously registered requirement can install a copied subproject from its pinned lock offline', async (t) => {
  const { file, bytes, files } = await lockedNpmFixture(t);
  const x = await project(t, {
    ...Object.fromEntries(Object.entries(files).map(([name, content]) => ['apps/ui/' + name, content])),
    'fixtures/broken/package.json': '{}',
    'fixtures/broken/package-lock.json': '{',
  });
  await mkdir(dirname(file), { recursive: true });
  const original = (await detectProjectProfile(x.repo, x.head)).profile;
  const profile = await strengthenProjectProfile(x.state, await approveProfile(x.state, original), [{
    id: 'copied-ui', label: 'Install and run the copied UI', stages: ['integration'],
    program: `
      import assert from 'node:assert/strict';
      import { execFileSync } from 'node:child_process';
      import { cpSync } from 'node:fs';
      import { join } from 'node:path';
      assert.equal(process.env.npm_config_offline, 'true');
      const cwd = join(process.env.TMPDIR, 'ui-copy');
      cpSync('apps/ui', cwd, { recursive: true });
      execFileSync('npm', ['ci','--prefer-offline','--no-audit','--no-fund'], { cwd, stdio: 'inherit' });
      execFileSync(process.execPath, ['check.cjs'], { cwd, stdio: 'inherit' });
    `,
  }]);
  // The live checkout is not an input. Damaged host bytes must not enter the private cache.
  await writeFile(join(x.repo, 'apps/ui/package-lock.json'), '{}');
  await writeFile(file, 'damaged');
  const damaged = (await x.run(profile)).checks.find(check => check.id === 'req.copied-ui')!;
  assert.equal(damaged.status, 'failed');
  assert.match(await diagnostics(x.state, damaged), /ENOTCACHED/);
  await writeFile(file, bytes);
  const receipt = await x.run(profile);
  const check = receipt.checks.find(check => check.id === 'req.copied-ui')!;
  assert.equal(check.status, 'passed', await diagnostics(x.state, check));
});

test('a first-discovered page with a live backend can receive its own delivery check without an impossible static contract', async (t) => {
  const x = await project(t, {
    'index.html': '<!doctype html><html><body><script src="main.js"></script></body></html>',
    'main.js': "fetch('/api/real-data').then(r=>r.json());",
  });
  const selection = await detectProjectProfile(x.repo, x.head);
  assert.equal(selection.kind, 'needs-requirement-check');
  assert.equal(
    selection.profile.checks.some((c) => c.id === 'static-entry'),
    false,
  );
  assert.ok(selection.needsRequirementCheck);
});
test('a successful npm build of a dynamic application remains valid without a fabricated static preview', async (t) => {
  const x = await project(t, {
    'package.json': JSON.stringify({ scripts: { build: 'node compile.cjs' } }),
    'index.html': '<html><body>template</body></html>',
    'compile.cjs':
      "const fs=require('fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/index.html',\"<html><body><script>fetch('/api/x')</script></body></html>\");",
  });
  const selection = await detectProjectProfile(x.repo, x.head);
  const d = await approveProfile(x.state, selection.profile);
  const result = await x.run(d);
  assert.equal(result.status, 'passed', await diagnostics(x.state, result.checks[0]));
  assert.equal(result.checks[0].output, undefined);
  assert.match(result.checks[0].outputNote ?? '', /project-specific/);
  assert.equal(requiresRequirementCheck(selection.profile), true);
});
