import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { appName, inventory, manifestFile, productId, verifyBundle } from '../packaging/bundle.mjs';
import { buildReceivedMacPackage } from '../scripts/package.mjs';
import { copyPayload, planPayload, verifyAppPayload, verifyInstallerFiles } from '../scripts/package-payload.mjs';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

async function scratch(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pararepo-package-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function fixture(t: TestContext) {
  const root = await scratch(t);
  const source = join(root, 'source'), wrapped = join(root, 'wrapped');
  for (const path of ['src', 'packaging', 'scripts', 'ui/src', 'ui/scripts', 'ui/licenses']) {
    const destination = join(source, path);
    await mkdir(dirname(destination), { recursive: true });
    await cp(new URL('../' + path, import.meta.url), destination, { recursive: true });
  }
  await mkdir(join(source, 'design', 'first-open'), { recursive: true });
  for (const path of ['README.md', 'LICENSE', 'design/first-open/NOTICE.txt', 'package.json', 'ui/index.html', 'ui/tsconfig.json',
    'ui/vite.config.ts', 'ui/package.json', 'ui/package-lock.json']) {
    await cp(new URL('../' + path, import.meta.url), join(source, path));
  }
  const samples = [
    'src/helpers/with space.sh', 'src/helpers/tool', 'src/helpers/config.toml',
    'src/hosts/deepseek/bundle/locale/other.json', 'ui/src/assets/image.gif',
    'ui/dist/assets/kernel.wasm', 'ui/dist/assets/raw data', 'ui/dist/manifest.webmanifest',
    'ui/dist/index.html', 'packaging/nested/config.json', 'scripts/helper.py',
  ];
  for (const path of [...samples, 'ui/test/private.txt', 'ui/node_modules/private.txt', 'ui/dist/.DS_Store']) {
    const target = join(source, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, Buffer.from([1, 2, 0, 3]));
  }
  await chmod(join(source, samples[0]), 0o755);
  const distribution = join(root, 'runtime'), node = join(distribution, 'bin', 'node');
  const npmRoot = join(distribution, 'npm');
  await mkdir(dirname(node), { recursive: true });
  await mkdir(npmRoot);
  await writeFile(node, 'runtime fixture');
  await writeFile(join(distribution, 'LICENSE'), 'Node license fixture');
  await writeFile(join(npmRoot, 'new file'), Buffer.from([1, 2, 0, 4]));
  await writeFile(join(npmRoot, '.npmrc'), 'not part of the distribution payload');
  const runtime = { distribution, node, npmRoot };
  return { source, wrapped, runtime, samples };
}

test('package plan maps runtime and UI inputs by path, preserving new file types and executable mode', async t => {
  const { source, wrapped, runtime, samples } = await fixture(t);
  const plan = await planPayload(source, runtime, 'zip', true);
  await copyPayload(wrapped, plan);
  const files = await inventory(join(wrapped, appName));
  verifyAppPayload(files, plan);
  await verifyInstallerFiles(wrapped, plan);
  const names = files.map(entry => entry.file);
  for (const path of [...samples, 'LICENSE', 'design/first-open/NOTICE.txt', 'src/snapshot-lock.pl', 'ui/vite.config.ts']) {
    assert.ok(names.includes('Contents/Resources/app/' + path), path);
  }
  assert.ok(names.includes('Contents/Resources/launcher/nested/config.json'));
  assert.ok(names.includes('Contents/Resources/runtime/lib/node_modules/npm/new file'));
  assert.equal(files.find(entry => entry.file.endsWith('/with space.sh'))?.executable, true);
  assert.ok(!names.some(path => /private.txt|\.npmrc|\.DS_Store|native-probe\.mjs/.test(path)));
  assert.ok(plan.has('00 安装指南 - Pararepo.pdf'));
  assert.ok(!names.some(path => path.endsWith('/first-open.pdf')));
});

test('the source plan catches an omitted file even when the bundle inventory is internally consistent', async t => {
  const { source, wrapped, runtime } = await fixture(t);
  const plan = await planPayload(source, runtime, 'zip', true);
  await copyPayload(wrapped, plan);
  const app = join(wrapped, appName);
  const payload = join(app, 'Contents/Resources/app');
  const script = join(payload, 'src/snapshot-lock.pl');
  await rm(script);
  const files = await inventory(app);
  await writeFile(manifestFile(app), JSON.stringify({ product: productId, format: 1, files }));
  await verifyBundle(app);
  assert.throws(() => verifyAppPayload(files, plan), /Missing package file: .*snapshot-lock\.pl/);
  await cp(join(source, 'src/snapshot-lock.pl'), script);
  const asset = join(payload, 'ui/dist/assets/kernel.wasm');
  await writeFile(asset, 'changed after copying');
  const changed = await inventory(app);
  assert.throws(() => verifyAppPayload(changed, plan), /kernel\.wasm/);
  await rm(join(wrapped, '安装 Pararepo.command'));
  await assert.rejects(verifyInstallerFiles(wrapped, plan), /Missing package file: 安装 Pararepo\.command/);
});

test('the builder blocks unsupported inputs and a recipe from a different commit', async t => {
  const { source, runtime } = await fixture(t);
  await symlink('/usr/bin/true', join(source, 'src', 'unexpected-link'));
  await assert.rejects(planPayload(source, runtime, 'dmg', true), /Unsupported package input type: src\/unexpected-link/);
  await rm(join(source, 'src', 'unexpected-link'));
  git(source, 'init', '-q');
  git(source, 'add', 'src');
  await assert.rejects(planPayload(source, runtime, 'dmg', false), /Add the new package input to Git: /);
  await writeFile(join(source, 'scripts', 'package.mjs'), '// A different packaging rule\n');
  git(source, 'add', '.');
  git(source, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'Different recipe');
  const head = git(source, 'rev-parse', 'HEAD');
  await assert.rejects(buildReceivedMacPackage(source, { head }), /Packaging recipe differs from the pinned source/);
});
